from __future__ import annotations

import json
import tempfile
import unittest
from datetime import datetime, timezone
from pathlib import Path

from indexnow import (
    CADRE_ORIGIN,
    EXPECTED_SITEMAP_URL_COUNT,
    INDEXNOW_ENDPOINT,
    MARKER_URL,
    MAX_URLS_PER_SUBMISSION,
    SITEMAP_NAMESPACE,
    SITEMAP_URL,
    FallbackError,
    HttpResponse,
    fetch_marker,
    parse_and_validate_sitemap,
    run_submission,
)


FINGERPRINT = f'sha256:{"a" * 64}'
OTHER_FINGERPRINT = f'sha256:{"b" * 64}'
COMMIT = "c" * 40
DUMMY_KEY = "test-indexnow-key"
KEY_LOCATION = f"{CADRE_ORIGIN}/{DUMMY_KEY}.txt"
VALID_MARKER = {
    "sourceFingerprint": FINGERPRINT,
    "RENDER_GIT_COMMIT": COMMIT,
}
VALID_URLS = [
    f"{CADRE_ORIGIN}/",
    *[
        f"{CADRE_ORIGIN}/expected-page-{index}.html"
        for index in range(1, EXPECTED_SITEMAP_URL_COUNT)
    ],
]


def sitemap(urls: list[str] = VALID_URLS) -> bytes:
    entries = "\n".join(
        f"  <url><loc>{url}</loc><lastmod>2026-08-22</lastmod></url>"
        for url in urls
    )
    return (
        '<?xml version="1.0" encoding="UTF-8"?>\n'
        f'<urlset xmlns="{SITEMAP_NAMESPACE}">\n{entries}\n</urlset>'
    ).encode()


class MockFetch:
    def __init__(
        self,
        *,
        marker: dict[str, str] = VALID_MARKER,
        sitemap_body: bytes | None = None,
        key_body: bytes = DUMMY_KEY.encode(),
        submission_status: int = 200,
    ) -> None:
        self.marker = marker
        self.sitemap_body = sitemap() if sitemap_body is None else sitemap_body
        self.key_body = key_body
        self.submission_status = submission_status
        self.calls: list[dict[str, object]] = []

    def __call__(
        self,
        url: str,
        *,
        method: str = "GET",
        headers=None,
        body: bytes | None = None,
    ) -> HttpResponse:
        self.calls.append({"url": url, "method": method, "body": body})
        if url == SITEMAP_URL and method == "GET":
            return HttpResponse(200, self.sitemap_body)
        if url == KEY_LOCATION and method == "GET":
            return HttpResponse(200, self.key_body)
        if url == MARKER_URL and method == "GET":
            return HttpResponse(200, json.dumps(self.marker).encode())
        if url == INDEXNOW_ENDPOINT and method == "POST":
            return HttpResponse(self.submission_status, b"")
        raise AssertionError(f"unexpected mocked request: {method} {url}")


class IndexNowTests(unittest.TestCase):
    def setUp(self) -> None:
        self.temporary_directory = tempfile.TemporaryDirectory(
            prefix="cadre-indexnow-test-"
        )
        self.state_file = str(
            Path(self.temporary_directory.name) / "state" / "submitted.json"
        )

    def tearDown(self) -> None:
        self.temporary_directory.cleanup()

    def assert_state_missing(self) -> None:
        self.assertFalse(Path(self.state_file).exists())

    def submission_arguments(self, fetch, **overrides):
        arguments = {
            "expected_fingerprint": FINGERPRINT,
            "cache_hit": False,
            "key": DUMMY_KEY,
            "state_file": self.state_file,
            "fetch": fetch,
        }
        arguments.update(overrides)
        return arguments

    def test_probe_validates_marker_and_fetches_only_the_exact_marker(self) -> None:
        fetch = MockFetch()
        marker = fetch_marker(fetch)
        self.assertEqual(marker.source_fingerprint, FINGERPRINT)
        self.assertEqual(marker.commit, COMMIT)
        self.assertEqual(
            [(call["url"], call["method"]) for call in fetch.calls],
            [(MARKER_URL, "GET")],
        )

    def test_seen_fingerprint_never_fetches_or_writes_state(self) -> None:
        def forbidden_fetch(*args, **kwargs):
            raise AssertionError("cache hits must not fetch")

        result = run_submission(
            **self.submission_arguments(
                forbidden_fetch,
                cache_hit=True,
                key=None,
            )
        )
        self.assertEqual(result["status"], "seen")
        self.assert_state_missing()

    def test_missing_key_fails_closed_before_fetching(self) -> None:
        def forbidden_fetch(*args, **kwargs):
            raise AssertionError("missing keys must fail before fetch")

        with self.assertRaisesRegex(FallbackError, "CADRE_INDEXNOW_KEY is required"):
            run_submission(
                **self.submission_arguments(forbidden_fetch, key=None)
            )
        self.assert_state_missing()

    def test_parser_rejects_malformed_comments_and_non_url_loc(self) -> None:
        invalid_sitemaps = [
            b'NOT XML<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"/>',
            (
                f'<urlset xmlns="{SITEMAP_NAMESPACE}">'
                f'<!-- <url><loc>{CADRE_ORIGIN}/comment</loc></url> -->'
                "</urlset>"
            ).encode(),
            (
                f'<urlset xmlns="{SITEMAP_NAMESPACE}">'
                f"<loc>{CADRE_ORIGIN}/outside-url</loc>"
                "</urlset>"
            ).encode(),
            (
                f'<urlset xmlns="{SITEMAP_NAMESPACE}">'
                f"<url><lastmod><loc>{CADRE_ORIGIN}/nested</loc></lastmod></url>"
                "</urlset>"
            ).encode(),
            (
                f'<urlset xmlns="{SITEMAP_NAMESPACE}">'
                f"<url>GARBAGE<loc>{CADRE_ORIGIN}/</loc></url>"
                "</urlset>"
            ).encode(),
            (
                f'<urlset xmlns="{SITEMAP_NAMESPACE}">'
                f"<?unexpected data?><url><loc>{CADRE_ORIGIN}/</loc></url>"
                "</urlset>"
            ).encode(),
        ]
        for invalid in invalid_sitemaps:
            with self.subTest(xml=invalid):
                with self.assertRaises(FallbackError):
                    parse_and_validate_sitemap(invalid)

    def test_parser_rejects_encoded_and_other_noncanonical_aliases(self) -> None:
        invalid_urls = [
            f"{CADRE_ORIGIN}/%61lias.html",
            f"{CADRE_ORIGIN}/bad%",
            f"{CADRE_ORIGIN}/a/../alias.html",
            f"{CADRE_ORIGIN}//alias.html",
            f"{CADRE_ORIGIN}:443/alias.html",
            f"https://user@cadre.cam/alias.html",
            f"{CADRE_ORIGIN}/alias.html?query=1",
            f"{CADRE_ORIGIN}/alias.html#fragment",
            f"{CADRE_ORIGIN}/&lt;bad&gt;",
            f'{CADRE_ORIGIN}/bad"quote',
            f"{CADRE_ORIGIN}/bad{{brace}}",
            f"{CADRE_ORIGIN}/bad|pipe",
            f"{CADRE_ORIGIN}/bad^caret",
            f"{CADRE_ORIGIN}/bad`tick",
            f"{CADRE_ORIGIN}/bad\x7fdel",
        ]
        for invalid_url in invalid_urls:
            with self.subTest(url=invalid_url):
                with self.assertRaises(FallbackError):
                    parse_and_validate_sitemap(sitemap([invalid_url]))

    def test_parser_enforces_url_count_boundaries_and_uniqueness(self) -> None:
        self.assertEqual(
            parse_and_validate_sitemap(sitemap([f"{CADRE_ORIGIN}/"])),
            [f"{CADRE_ORIGIN}/"],
        )
        maximum_urls = [f"{CADRE_ORIGIN}/page-{index}.html" for index in range(10_000)]
        self.assertEqual(
            len(parse_and_validate_sitemap(sitemap(maximum_urls))),
            MAX_URLS_PER_SUBMISSION,
        )

        for invalid_urls in (
            [],
            [f"{CADRE_ORIGIN}/", f"{CADRE_ORIGIN}/"],
            [
                f"{CADRE_ORIGIN}/page-{index}.html"
                for index in range(MAX_URLS_PER_SUBMISSION + 1)
            ],
        ):
            with self.subTest(count=len(invalid_urls)):
                with self.assertRaises(FallbackError):
                    parse_and_validate_sitemap(sitemap(invalid_urls))

    def test_sitemap_validation_failure_never_submits_or_writes_state(self) -> None:
        fetch = MockFetch(
            sitemap_body=sitemap(
                [f"{CADRE_ORIGIN}/", "https://example.com/not-cadre"]
            )
        )
        with self.assertRaisesRegex(FallbackError, "canonical same-origin"):
            run_submission(**self.submission_arguments(fetch))
        self.assertFalse(any(call["method"] == "POST" for call in fetch.calls))
        self.assert_state_missing()

    def test_live_sitemap_requires_exact_expected_count_before_key_or_post(self) -> None:
        for count in (
            EXPECTED_SITEMAP_URL_COUNT - 1,
            EXPECTED_SITEMAP_URL_COUNT + 1,
        ):
            with self.subTest(count=count):
                fetch = MockFetch(
                    sitemap_body=sitemap(
                        [f"{CADRE_ORIGIN}/page-{index}.html" for index in range(count)]
                    )
                )
                with self.assertRaisesRegex(
                    FallbackError,
                    rf"exactly {EXPECTED_SITEMAP_URL_COUNT} canonical URLs; found {count}",
                ):
                    run_submission(**self.submission_arguments(fetch))
                self.assertEqual(
                    [(call["url"], call["method"]) for call in fetch.calls],
                    [(SITEMAP_URL, "GET")],
                )
                self.assert_state_missing()

    def test_key_verification_failure_never_rechecks_marker_or_submits(self) -> None:
        fetch = MockFetch(key_body=b"wrong-test-key")
        with self.assertRaisesRegex(FallbackError, "does not contain the configured key"):
            run_submission(**self.submission_arguments(fetch))
        self.assertEqual(
            [(call["url"], call["method"]) for call in fetch.calls],
            [(SITEMAP_URL, "GET"), (KEY_LOCATION, "GET")],
        )
        self.assert_state_missing()

    def test_non_200_indexnow_response_never_writes_state(self) -> None:
        fetch = MockFetch(submission_status=202)
        with self.assertRaisesRegex(FallbackError, "HTTP 202; no cache state was written"):
            run_submission(**self.submission_arguments(fetch))
        self.assertEqual(
            sum(call["method"] == "POST" for call in fetch.calls),
            1,
        )
        self.assert_state_missing()

    def test_deployment_race_aborts_as_the_last_operation_before_post(self) -> None:
        fetch = MockFetch(
            marker={**VALID_MARKER, "sourceFingerprint": OTHER_FINGERPRINT}
        )
        with self.assertRaisesRegex(FallbackError, "deployment changed during validation"):
            run_submission(**self.submission_arguments(fetch))
        self.assertEqual(
            [(call["url"], call["method"]) for call in fetch.calls[-1:]],
            [(MARKER_URL, "GET")],
        )
        self.assertFalse(any(call["method"] == "POST" for call in fetch.calls))
        self.assert_state_missing()

    def test_http_200_writes_state_after_posting_the_exact_sitemap(self) -> None:
        fetch = MockFetch()
        result = run_submission(
            **self.submission_arguments(
                fetch,
                now=lambda: datetime(2026, 8, 22, tzinfo=timezone.utc),
            )
        )
        self.assertEqual(result["status"], "submitted")
        self.assertEqual(result["urlCount"], len(VALID_URLS))
        self.assertEqual(
            [(call["url"], call["method"]) for call in fetch.calls[-2:]],
            [(MARKER_URL, "GET"), (INDEXNOW_ENDPOINT, "POST")],
        )

        post = next(call for call in fetch.calls if call["method"] == "POST")
        self.assertEqual(
            json.loads(post["body"]),
            {
                "host": "cadre.cam",
                "key": DUMMY_KEY,
                "keyLocation": KEY_LOCATION,
                "urlList": VALID_URLS,
            },
        )
        self.assertEqual(
            json.loads(Path(self.state_file).read_text()),
            {
                "schemaVersion": 1,
                "sourceFingerprint": FINGERPRINT,
                "commit": COMMIT,
                "sitemapUrl": SITEMAP_URL,
                "urlCount": len(VALID_URLS),
                "submittedAt": "2026-08-22T00:00:00.000Z",
            },
        )


if __name__ == "__main__":
    unittest.main()
