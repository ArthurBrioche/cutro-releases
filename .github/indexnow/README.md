# IndexNow deployment fallback

This directory contains a deliberately small public-repository fallback for
Cadre sitemap submissions. The private application repository remains the
source of the deploy marker and site; this automation only observes public
deployment evidence and never changes production.

The hourly schedule is off since 2 January 2027, so the workflow submits only
when someone starts it by hand. To turn the schedule on again, uncomment
`schedule:` in `.github/workflows/indexnow-deploy-fallback.yml`.

On each manual run (and each hourly run, when the schedule is on), the workflow:

1. reads only `https://cadre.cam/.well-known/cadre-deploy.json` to discover and
   validate the live SHA-256 source fingerprint and 40-character commit;
2. restores an exact, fingerprint-scoped Actions cache key, with no prefix or
   fallback restore;
3. exits successfully on a cache hit without reading the sitemap or submitting;
4. on a miss, validates the live sitemap as exactly 35 unique canonical
   `https://cadre.cam` URLs, within IndexNow's 1-10,000 URL submission bound,
   and verifies the configured IndexNow key at its derived public key location;
5. re-reads the deploy marker immediately before POST and aborts if the
   fingerprint changed; and
6. writes cacheable state only after IndexNow returns HTTP 200.

The live job derives the verification URL from the repository Actions secret
`CADRE_INDEXNOW_KEY`. It never prints the key. Pull-request checks run only the
mocked unit tests and never receive that secret or make live requests.

The exact count is a deployment contract. Do not merge a count update before
the matching sitemap is live: a scheduled cache-miss run against the older
sitemap will fail closed before key verification or submission. Exact cache
hits keep their existing behavior and do not fetch the sitemap.

Run the tests locally with:

```sh
python3 -m unittest discover -s .github/indexnow -p 'test_*.py' -v
```

GitHub can automatically disable scheduled workflows in public repositories
after 60 days without repository activity. When the schedule is on, maintainers
should treat it as a fallback, keep the repository active, and re-enable the
workflow from the Actions page if GitHub reports that it has been disabled. Manual
`workflow_dispatch` runs remain available after the workflow reaches the
default branch.
