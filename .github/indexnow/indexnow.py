#!/usr/bin/env python3
"""Validate a Cadre deploy and submit its exact sitemap to IndexNow."""

from __future__ import annotations

import json
import os
import re
import sys
import urllib.error
import urllib.request
import xml.etree.ElementTree as ET
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Callable, Mapping
from urllib.parse import urlsplit, urlunsplit


CADRE_ORIGIN = "https://cadre.cam"
MARKER_URL = f"{CADRE_ORIGIN}/.well-known/cadre-deploy.json"
SITEMAP_URL = f"{CADRE_ORIGIN}/sitemap.xml"
INDEXNOW_ENDPOINT = "https://api.indexnow.org/indexnow"
SITEMAP_NAMESPACE = "http://www.sitemaps.org/schemas/sitemap/0.9"
MAX_URLS_PER_SUBMISSION = 10_000
# Deployment contract: update this only after the matching canonical sitemap is
# live. A cache miss fails closed when the observed count does not match.
# 35 URLs as of the 2026-12-17 sitemap (website/sitemap.xml in the private repo).
EXPECTED_SITEMAP_URL_COUNT = 36

SOURCE_FINGERPRINT_PATTERN = re.compile(r"^sha256:[a-f0-9]{64}$")
COMMIT_PATTERN = re.compile(r"^[a-f0-9]{40}$")
INDEXNOW_KEY_PATTERN = re.compile(r"^[A-Za-z0-9-]{8,128}$")
CANONICAL_PATH_PATTERN = re.compile(r"^/[A-Za-z0-9._~!$&'()*+,;=:@/-]*$")


class FallbackError(RuntimeError):
    """A safe, user-facing validation or submission error."""


@dataclass(frozen=True)
class HttpResponse:
    status: int
    body: bytes


@dataclass(frozen=True)
class Marker:
    source_fingerprint: str
    commit: str


Fetch = Callable[..., HttpResponse]


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, request, file_pointer, code, message, headers, new_url):
        return None


_OPENER = urllib.request.build_opener(_NoRedirect())


def live_fetch(
    url: str,
    *,
    method: str = "GET",
    headers: Mapping[str, str] | None = None,
    body: bytes | None = None,
) -> HttpResponse:
    request_headers = {
        "Cache-Control": "no-cache",
        "User-Agent": "cadre-indexnow-fallback/1",
        **dict(headers or {}),
    }
    request = urllib.request.Request(
        url,
        data=body,
        headers=request_headers,
        method=method,
    )

    try:
        with _OPENER.open(request, timeout=20) as response:
            return HttpResponse(status=response.status, body=response.read())
    except urllib.error.HTTPError as error:
        return HttpResponse(status=error.code, body=error.read())
    except (OSError, urllib.error.URLError) as error:
        raise FallbackError("A required network request failed.") from error


def _require_http_200(response: HttpResponse, resource_name: str) -> HttpResponse:
    if response.status != 200:
        raise FallbackError(f"{resource_name} returned HTTP {response.status}.")
    return response


def validate_marker(value: object) -> Marker:
    if not isinstance(value, dict):
        raise FallbackError("The deployment marker must be a JSON object.")

    source_fingerprint = value.get("sourceFingerprint")
    commit = value.get("RENDER_GIT_COMMIT")

    if not isinstance(source_fingerprint, str) or not SOURCE_FINGERPRINT_PATTERN.fullmatch(
        source_fingerprint
    ):
        raise FallbackError(
            "The deployment marker has an invalid SHA-256 source fingerprint."
        )

    if not isinstance(commit, str) or not COMMIT_PATTERN.fullmatch(commit):
        raise FallbackError(
            "The deployment marker has an invalid 40-character commit."
        )

    return Marker(source_fingerprint=source_fingerprint, commit=commit)


def fetch_marker(fetch: Fetch = live_fetch) -> Marker:
    response = _require_http_200(
        fetch(
            MARKER_URL,
            method="GET",
            headers={"Accept": "application/json"},
        ),
        "The deployment marker",
    )

    try:
        value = json.loads(response.body.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError) as error:
        raise FallbackError("The deployment marker is not valid UTF-8 JSON.") from error

    return validate_marker(value)


def _canonical_cadre_url(raw_url: str) -> str:
    if not raw_url.isascii() or any(
        ord(character) <= 0x20 or ord(character) == 0x7F for character in raw_url
    ):
        raise FallbackError("The sitemap contains a non-canonical URL.")

    try:
        parsed = urlsplit(raw_url)
        port = parsed.port
    except ValueError as error:
        raise FallbackError("The sitemap contains an invalid URL.") from error

    is_canonical = (
        parsed.scheme == "https"
        and parsed.netloc == "cadre.cam"
        and parsed.hostname == "cadre.cam"
        and parsed.username is None
        and parsed.password is None
        and port is None
        and parsed.path.startswith("/")
        and CANONICAL_PATH_PATTERN.fullmatch(parsed.path) is not None
        and parsed.query == ""
        and parsed.fragment == ""
        and "%" not in parsed.path
        and "\\" not in parsed.path
        and "//" not in parsed.path
        and all(segment not in {".", ".."} for segment in parsed.path.split("/"))
        and urlunsplit(parsed) == raw_url
    )

    if not is_canonical:
        raise FallbackError(
            "Every sitemap URL must be a canonical same-origin Cadre HTTPS URL."
        )

    return urlunsplit(parsed)


def parse_and_validate_sitemap(xml_bytes: bytes) -> list[str]:
    if not isinstance(xml_bytes, bytes):
        raise FallbackError("The sitemap response must be bytes.")

    declaration_removed = re.sub(
        br"^(?:\xef\xbb\xbf)?<\?xml\s[^?]*\?>",
        b"",
        xml_bytes,
        count=1,
        flags=re.IGNORECASE,
    )
    if (
        b"<!--" in xml_bytes
        or re.search(br"<!DOCTYPE", xml_bytes, re.IGNORECASE)
        or b"<?" in declaration_removed
    ):
        raise FallbackError(
            "The sitemap must not contain comments, processing instructions, or a document type."
        )

    try:
        root = ET.fromstring(xml_bytes)
    except ET.ParseError as error:
        raise FallbackError("The sitemap is not well-formed XML.") from error

    urlset_tag = f"{{{SITEMAP_NAMESPACE}}}urlset"
    url_tag = f"{{{SITEMAP_NAMESPACE}}}url"
    loc_tag = f"{{{SITEMAP_NAMESPACE}}}loc"

    if root.tag != urlset_tag:
        raise FallbackError("The sitemap root must be a standard urlset.")

    if root.text and root.text.strip():
        raise FallbackError("The sitemap urlset must contain only url elements.")

    urls: list[str] = []
    for child in root:
        if child.tag != url_tag:
            raise FallbackError("Every direct urlset child must be a url element.")
        if child.tail and child.tail.strip():
            raise FallbackError("The sitemap urlset must contain only url elements.")
        if child.text and child.text.strip():
            raise FallbackError("Every sitemap url must contain only child elements.")

        for element in child:
            if element.tail and element.tail.strip():
                raise FallbackError(
                    "Every sitemap url must contain only child elements."
                )

        loc_elements = [element for element in child if element.tag == loc_tag]
        if len(loc_elements) != 1:
            raise FallbackError("Every sitemap url must contain exactly one direct loc.")

        loc = loc_elements[0]
        if list(loc) or loc.text is None or not loc.text.strip():
            raise FallbackError("Every sitemap loc must contain one URL as text.")

        urls.append(_canonical_cadre_url(loc.text.strip()))

    if not 1 <= len(urls) <= MAX_URLS_PER_SUBMISSION:
        raise FallbackError(
            f"The sitemap must contain between 1 and {MAX_URLS_PER_SUBMISSION} URLs."
        )

    if len(set(urls)) != len(urls):
        raise FallbackError("The sitemap URLs must be unique.")

    return urls


def fetch_sitemap(fetch: Fetch = live_fetch) -> list[str]:
    response = _require_http_200(
        fetch(
            SITEMAP_URL,
            method="GET",
            headers={"Accept": "application/xml, text/xml"},
        ),
        "The sitemap",
    )
    urls = parse_and_validate_sitemap(response.body)
    if len(urls) != EXPECTED_SITEMAP_URL_COUNT:
        raise FallbackError(
            "The live sitemap must contain exactly "
            f"{EXPECTED_SITEMAP_URL_COUNT} canonical URLs; found {len(urls)}."
        )
    return urls


def _validate_indexnow_key(key: str | None) -> str:
    if not isinstance(key, str) or not INDEXNOW_KEY_PATTERN.fullmatch(key):
        raise FallbackError(
            "CADRE_INDEXNOW_KEY is required and must be an 8-128 character IndexNow key."
        )
    return key


def _key_location(key: str) -> str:
    return f"{CADRE_ORIGIN}/{_validate_indexnow_key(key)}.txt"


def verify_indexnow_key(fetch: Fetch, key: str, key_location: str) -> None:
    response = _require_http_200(
        fetch(
            key_location,
            method="GET",
            headers={"Accept": "text/plain"},
        ),
        "The IndexNow verification endpoint",
    )

    try:
        value = response.body.decode("utf-8")
    except UnicodeDecodeError as error:
        raise FallbackError(
            "The IndexNow verification endpoint is not valid UTF-8."
        ) from error

    if value.removesuffix("\r\n").removesuffix("\n") != key:
        raise FallbackError(
            "The IndexNow verification endpoint does not contain the configured key."
        )


def _submitted_at(now: Callable[[], datetime]) -> str:
    moment = now().astimezone(timezone.utc)
    return moment.isoformat(timespec="milliseconds").replace("+00:00", "Z")


def run_submission(
    *,
    expected_fingerprint: str | None,
    cache_hit: bool,
    key: str | None,
    state_file: str | None,
    fetch: Fetch = live_fetch,
    now: Callable[[], datetime] = lambda: datetime.now(timezone.utc),
) -> dict[str, object]:
    if not isinstance(expected_fingerprint, str) or not SOURCE_FINGERPRINT_PATTERN.fullmatch(
        expected_fingerprint
    ):
        raise FallbackError("EXPECTED_SOURCE_FINGERPRINT is invalid.")

    if cache_hit:
        return {"status": "seen", "sourceFingerprint": expected_fingerprint}

    validated_key = _validate_indexnow_key(key)
    if not isinstance(state_file, str) or not state_file:
        raise FallbackError("INDEXNOW_STATE_FILE is required.")

    key_location = _key_location(validated_key)
    url_list = fetch_sitemap(fetch)
    verify_indexnow_key(fetch, validated_key, key_location)

    # Deliberately keep this as the last network operation before POST. If a
    # deploy races validation, a mixed marker/sitemap state is never submitted.
    marker = fetch_marker(fetch)
    if marker.source_fingerprint != expected_fingerprint:
        raise FallbackError(
            "The deployment changed during validation; retry on the next run."
        )

    request_body = json.dumps(
        {
            "host": "cadre.cam",
            "key": validated_key,
            "keyLocation": key_location,
            "urlList": url_list,
        },
        separators=(",", ":"),
    ).encode("utf-8")
    response = fetch(
        INDEXNOW_ENDPOINT,
        method="POST",
        headers={
            "Accept": "application/json",
            "Content-Type": "application/json; charset=utf-8",
        },
        body=request_body,
    )

    if response.status != 200:
        raise FallbackError(
            f"IndexNow returned HTTP {response.status}; no cache state was written."
        )

    state: dict[str, object] = {
        "schemaVersion": 1,
        "sourceFingerprint": marker.source_fingerprint,
        "commit": marker.commit,
        "sitemapUrl": SITEMAP_URL,
        "urlCount": len(url_list),
        "submittedAt": _submitted_at(now),
    }

    state_path = Path(state_file)
    state_path.parent.mkdir(parents=True, exist_ok=True)
    with state_path.open("x", encoding="utf-8") as file:
        json.dump(state, file, indent=2)
        file.write("\n")

    return {"status": "submitted", **state}


def _cache_hit(value: str | None) -> bool:
    if value == "true":
        return True
    if value in {None, "", "false"}:
        return False
    raise FallbackError("INDEXNOW_CACHE_HIT must be true or false.")


def main() -> int:
    command = sys.argv[1] if len(sys.argv) > 1 else None

    if command == "probe":
        marker = fetch_marker()
        print(f"source_fingerprint={marker.source_fingerprint}")
        return 0

    if command == "submit":
        result = run_submission(
            expected_fingerprint=os.environ.get("EXPECTED_SOURCE_FINGERPRINT"),
            cache_hit=_cache_hit(os.environ.get("INDEXNOW_CACHE_HIT")),
            key=os.environ.get("CADRE_INDEXNOW_KEY"),
            state_file=os.environ.get("INDEXNOW_STATE_FILE"),
        )
        if result["status"] == "seen":
            print("This deployment fingerprint was already submitted.")
        else:
            print(f'Submitted {result["urlCount"]} sitemap URLs to IndexNow.')
        return 0

    raise FallbackError("Usage: python3 indexnow.py <probe|submit>")


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except FallbackError as error:
        print(f"IndexNow fallback failed: {error}", file=sys.stderr)
        raise SystemExit(1) from None
