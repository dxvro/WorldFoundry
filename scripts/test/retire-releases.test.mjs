// Tests for scripts/retire-releases.mjs using a fake fetch (no network).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  buildRetiredNote,
  expectedReleaseAssets,
  main,
  parseReleaseTag,
  prependRetiredNote,
  retireReleases,
} from '../retire-releases.mjs';

const REPO = 'dxvro/WorldFoundry';
const TOKEN = 'ghs_super_secret_test_token_12345';

function fullAssets(version, startId = 100) {
  return expectedReleaseAssets(version).map((name, index) => ({
    id: startId + index,
    name,
    state: 'uploaded',
    size: 1024 + index,
  }));
}

function makeRelease({ id, tag, body = `Notes for ${tag}`, draft = false, prerelease = false, assets = [] }) {
  return { id, tag_name: tag, body, draft, prerelease, assets };
}

// Stateful fake GitHub API supporting tag lookup, paginated listing, release PATCH and asset DELETE.
function createFakeGithub({
  repo = REPO,
  releases = [],
  pages = null,
  pageLinks = null,
  onPatch = null,
  onDelete = null,
  tagOverride = null,
} = {}) {
  const store = releases.map((release) => ({
    ...release,
    assets: release.assets.map((asset) => ({ ...asset })),
  }));
  const calls = [];

  const fetch = async (url, init = {}) => {
    const method = (init.method ?? 'GET').toUpperCase();
    const parsed = new URL(url);
    const body = init.body === undefined ? null : JSON.parse(init.body);
    calls.push({ method, url: parsed.pathname + parsed.search, headers: init.headers ?? {}, body });

    const tagMatch = new RegExp(`^/repos/${repo}/releases/tags/(.+)$`).exec(parsed.pathname);
    if (method === 'GET' && tagMatch !== null) {
      const requestedTag = decodeURIComponent(tagMatch[1]);
      if (tagOverride !== null) return tagOverride(requestedTag, store);
      const found = store.find((r) => r.tag_name === requestedTag && !r.draft);
      if (found === undefined) return new Response(JSON.stringify({ message: 'Not Found' }), { status: 404 });
      return new Response(JSON.stringify(found), { status: 200, headers: { 'content-type': 'application/json' } });
    }

    if (method === 'GET' && parsed.pathname === `/repos/${repo}/releases`) {
      const page = Number(parsed.searchParams.get('page') ?? '1');
      if (pages !== null) {
        const pageItems = pages[page - 1] ?? [];
        const headers = { 'content-type': 'application/json' };
        if (pageLinks?.[page - 1] !== undefined && pageLinks[page - 1] !== null) headers.link = pageLinks[page - 1];
        return new Response(JSON.stringify(pageItems), { status: 200, headers });
      }
      const perPage = Number(parsed.searchParams.get('per_page') ?? '100');
      const start = (page - 1) * perPage;
      const slice = store.slice(start, start + perPage);
      return new Response(JSON.stringify(slice), { status: 200, headers: { 'content-type': 'application/json' } });
    }

    const patchMatch = new RegExp(`^/repos/${repo}/releases/(\\d+)$`).exec(parsed.pathname);
    if (method === 'PATCH' && patchMatch !== null) {
      const id = Number(patchMatch[1]);
      if (onPatch !== null) {
        const custom = await onPatch(id, body, store);
        if (custom !== undefined) return custom;
      }
      const target = store.find((r) => r.id === id);
      if (target === undefined) return new Response(JSON.stringify({ message: 'Not Found' }), { status: 404 });
      target.body = body.body;
      return new Response(JSON.stringify(target), { status: 200, headers: { 'content-type': 'application/json' } });
    }

    const deleteMatch = new RegExp(`^/repos/${repo}/releases/assets/(\\d+)$`).exec(parsed.pathname);
    if (method === 'DELETE' && deleteMatch !== null) {
      const assetId = Number(deleteMatch[1]);
      if (onDelete !== null) {
        const custom = await onDelete(assetId, store);
        if (custom !== undefined) return custom;
      }
      for (const release of store) {
        const index = release.assets.findIndex((a) => a.id === assetId);
        if (index !== -1) {
          release.assets.splice(index, 1);
          return new Response(null, { status: 204 });
        }
      }
      return new Response(JSON.stringify({ message: 'Not Found' }), { status: 404 });
    }

    return new Response(JSON.stringify({ message: `Unexpected request ${method} ${parsed.pathname}` }), { status: 500 });
  };

  return { fetch, calls, store };
}

test('retire-releases: normal case keeps previous version, updates notes first, then deletes old files', async () => {
  const gh = createFakeGithub({
    releases: [
      makeRelease({ id: 4, tag: 'v0.16.0', body: 'Latest release notes.', assets: fullAssets('0.16.0', 400) }),
      makeRelease({ id: 3, tag: 'v0.16.0-rc.1', body: '', prerelease: true, assets: [{ id: 301, name: 'worldfoundry-0.16.0-rc.1-setup.exe', state: 'uploaded', size: 500 }] }),
      makeRelease({ id: 2, tag: 'v0.15.0', body: 'Previous release notes.', assets: [
        { id: 201, name: 'worldfoundry-0.15.0-setup.exe', state: 'uploaded', size: 1500 },
        { id: 202, name: 'SHA256SUMS.txt', state: 'uploaded', size: 250 },
      ] }),
      makeRelease({ id: 1, tag: 'v0.14.0', body: 'Old release notes.', assets: [
        { id: 101, name: 'worldfoundry-0.14.0-setup.exe', state: 'uploaded', size: 1000 },
        { id: 102, name: 'SHA256SUMS.txt', state: 'uploaded', size: 200 },
      ] }),
    ],
  });
  const logs = [];
  const result = await retireReleases({ token: TOKEN, repo: REPO, tag: 'v0.16.0', fetch: gh.fetch, log: (m) => logs.push(m) });

  assert.deepEqual(result.failures, []);
  assert.equal(result.keptRelease, 'v0.15.0');
  assert.deepEqual(result.retiredReleases, ['v0.16.0-rc.1', 'v0.14.0']);
  assert.deepEqual(result.updatedNotes, ['v0.16.0-rc.1', 'v0.14.0']);
  assert.equal(result.deletedAssets, 3);

  // New release keeps its body and all 6 files
  assert.equal(gh.store[0].body, 'Latest release notes.');
  assert.equal(gh.store[0].assets.length, 6);

  // Version before keeps its body and all its files untouched
  assert.equal(gh.store[2].body, 'Previous release notes.');
  assert.deepEqual(gh.store[2].assets.map((a) => a.id), [201, 202]);

  // Older releases got the exact note in front and lost their files
  const expectedNote = '> **Old version, no longer available for download.** It has known security holes. Please use the [latest version](https://github.com/dxvro/WorldFoundry/releases/latest). Installed versions can still update themselves under **System > Updates**.';
  assert.equal(gh.store[1].body, `${expectedNote}\n`);
  assert.deepEqual(gh.store[1].assets, []);
  assert.equal(gh.store[3].body, `${expectedNote}\n\nOld release notes.`);
  assert.deepEqual(gh.store[3].assets, []);

  // Order: PATCH comes before DELETE for each retired release
  const writeCalls = gh.calls.filter((c) => c.method === 'PATCH' || c.method === 'DELETE').map((c) => `${c.method} ${c.url}`);
  assert.deepEqual(writeCalls, [
    `PATCH /repos/${REPO}/releases/3`,
    `DELETE /repos/${REPO}/releases/assets/301`,
    `PATCH /repos/${REPO}/releases/1`,
    `DELETE /repos/${REPO}/releases/assets/101`,
    `DELETE /repos/${REPO}/releases/assets/102`,
  ]);

  // Log names the kept release; token sent in header and never printed in logs
  assert.ok(logs.some((line) => line.includes('v0.15.0')));
  assert.equal(gh.calls[0].headers.authorization, `Bearer ${TOKEN}`);
  assert.ok(!logs.join('\n').includes(TOKEN));
});

test('retire-releases: incomplete new release deletes nothing', async () => {
  const cases = [
    ['missing file', fullAssets('0.16.0', 300).slice(0, 5), /SHA256SUMS\.txt\.sig \(missing\)/],
    ['asset not uploaded', fullAssets('0.16.0', 300).map((a, i) => (i === 0 ? { ...a, state: 'starter' } : a)), /state: starter/],
    ['asset size 0', fullAssets('0.16.0', 300).map((a, i) => (i === 1 ? { ...a, size: 0 } : a)), /size: 0/],
  ];

  for (const [label, assets, expectedError] of cases) {
    const gh = createFakeGithub({
      releases: [
        makeRelease({ id: 3, tag: 'v0.16.0', assets }),
        makeRelease({ id: 2, tag: 'v0.15.0', assets: [{ id: 201, name: 'prev.zip', state: 'uploaded', size: 100 }] }),
        makeRelease({ id: 1, tag: 'v0.14.0', assets: [{ id: 101, name: 'old.zip', state: 'uploaded', size: 100 }] }),
      ],
    });
    await assert.rejects(
      retireReleases({ token: TOKEN, repo: REPO, tag: 'v0.16.0', fetch: gh.fetch, log: () => {} }),
      expectedError,
      label,
    );
    assert.deepEqual(gh.calls.filter((c) => c.method === 'PATCH' || c.method === 'DELETE'), [], `${label}: no writes`);
    assert.equal(gh.store[1].assets.length, 1, `${label}: previous asset untouched`);
    assert.equal(gh.store[2].assets.length, 1, `${label}: old asset untouched`);
  }

  // Tag does not exist on GitHub at all
  const missing = createFakeGithub({
    releases: [
      makeRelease({ id: 2, tag: 'v0.15.0', assets: [{ id: 201, name: 'prev.zip', state: 'uploaded', size: 100 }] }),
      makeRelease({ id: 1, tag: 'v0.14.0', assets: [{ id: 101, name: 'old.zip', state: 'uploaded', size: 100 }] }),
    ],
  });
  await assert.rejects(
    retireReleases({ token: TOKEN, repo: REPO, tag: 'v0.16.0', fetch: missing.fetch, log: () => {} }),
    /not found/,
  );
  assert.equal(missing.store[0].assets.length, 1);
  assert.equal(missing.store[1].assets.length, 1);
});

test('retire-releases: draft or pre-release as new release deletes nothing', async () => {
  // Draft returned by tag endpoint
  const draftGh = createFakeGithub({
    releases: [
      makeRelease({ id: 3, tag: 'v0.16.0', draft: true, assets: fullAssets('0.16.0', 300) }),
      makeRelease({ id: 2, tag: 'v0.15.0', assets: [{ id: 201, name: 'prev.zip', state: 'uploaded', size: 100 }] }),
      makeRelease({ id: 1, tag: 'v0.14.0', assets: [{ id: 101, name: 'old.zip', state: 'uploaded', size: 100 }] }),
    ],
    tagOverride: (_tag, store) => new Response(JSON.stringify(store[0]), { status: 200 }),
  });
  await assert.rejects(
    retireReleases({ token: TOKEN, repo: REPO, tag: 'v0.16.0', fetch: draftGh.fetch, log: () => {} }),
    /draft/,
  );
  assert.deepEqual(draftGh.calls.filter((c) => c.method === 'PATCH' || c.method === 'DELETE'), []);
  assert.equal(draftGh.store[1].assets.length, 1);
  assert.equal(draftGh.store[2].assets.length, 1);

  // Release flagged as prerelease on GitHub
  const preFlagGh = createFakeGithub({
    releases: [
      makeRelease({ id: 3, tag: 'v0.16.0', prerelease: true, assets: fullAssets('0.16.0', 300) }),
      makeRelease({ id: 2, tag: 'v0.15.0', assets: [{ id: 201, name: 'prev.zip', state: 'uploaded', size: 100 }] }),
      makeRelease({ id: 1, tag: 'v0.14.0', assets: [{ id: 101, name: 'old.zip', state: 'uploaded', size: 100 }] }),
    ],
  });
  await assert.rejects(
    retireReleases({ token: TOKEN, repo: REPO, tag: 'v0.16.0', fetch: preFlagGh.fetch, log: () => {} }),
    /pre-release/,
  );
  assert.deepEqual(preFlagGh.calls.filter((c) => c.method === 'PATCH' || c.method === 'DELETE'), []);
  assert.equal(preFlagGh.store[1].assets.length, 1);
  assert.equal(preFlagGh.store[2].assets.length, 1);

  // Tag itself has a pre-release suffix
  const preTagGh = createFakeGithub({
    releases: [
      makeRelease({ id: 3, tag: 'v0.16.0-rc.1', prerelease: true, assets: fullAssets('0.16.0-rc.1', 300) }),
      makeRelease({ id: 2, tag: 'v0.15.0', assets: [{ id: 201, name: 'prev.zip', state: 'uploaded', size: 100 }] }),
      makeRelease({ id: 1, tag: 'v0.14.0', assets: [{ id: 101, name: 'old.zip', state: 'uploaded', size: 100 }] }),
    ],
  });
  await assert.rejects(
    retireReleases({ token: TOKEN, repo: REPO, tag: 'v0.16.0-rc.1', fetch: preTagGh.fetch, log: () => {} }),
    /pre-release/,
  );
  assert.equal(preTagGh.calls.length, 0);
  assert.equal(preTagGh.store[1].assets.length, 1);
  assert.equal(preTagGh.store[2].assets.length, 1);
});

test('retire-releases: newer releases, drafts and foreign tags are left untouched', async () => {
  const gh = createFakeGithub({
    releases: [
      makeRelease({ id: 10, tag: 'v0.17.0', assets: [{ id: 1001, name: 'newer.zip', state: 'uploaded', size: 50 }] }),
      makeRelease({ id: 9, tag: 'v0.16.1-rc.1', prerelease: true, assets: [{ id: 901, name: 'newer-rc.zip', state: 'uploaded', size: 50 }] }),
      makeRelease({ id: 8, tag: 'v0.16.0', assets: fullAssets('0.16.0', 800) }),
      makeRelease({ id: 7, tag: 'v0.15.1', draft: true, assets: [{ id: 701, name: 'draft.zip', state: 'uploaded', size: 50 }] }),
      makeRelease({ id: 6, tag: 'nightly', assets: [{ id: 601, name: 'nightly.zip', state: 'uploaded', size: 50 }] }),
      makeRelease({ id: 5, tag: '0.14.0', assets: [{ id: 501, name: 'no-v.zip', state: 'uploaded', size: 50 }] }),
      makeRelease({ id: 4, tag: 'v0.14', assets: [{ id: 401, name: 'short.zip', state: 'uploaded', size: 50 }] }),
      makeRelease({ id: 3, tag: 'v0.14.0+meta', assets: [{ id: 301, name: 'meta.zip', state: 'uploaded', size: 50 }] }),
      makeRelease({ id: 2, tag: 'v0.15.0', assets: [{ id: 201, name: 'prev.zip', state: 'uploaded', size: 50 }] }),
      makeRelease({ id: 1, tag: 'v0.13.0', assets: [{ id: 101, name: 'old.zip', state: 'uploaded', size: 50 }] }),
    ],
  });

  const result = await retireReleases({ token: TOKEN, repo: REPO, tag: 'v0.16.0', fetch: gh.fetch, log: () => {} });

  assert.deepEqual(result.failures, []);
  assert.equal(result.keptRelease, 'v0.15.0');
  assert.deepEqual(result.retiredReleases, ['v0.13.0']);
  assert.equal(result.deletedAssets, 1);

  for (const release of gh.store) {
    if (release.tag_name === 'v0.13.0') {
      assert.equal(release.assets.length, 0);
      assert.ok(release.body.startsWith('> **Old version'));
    } else {
      assert.ok(release.assets.length > 0, `${release.tag_name} keeps its assets`);
      assert.ok(!release.body.startsWith('> **Old version'), `${release.tag_name} keeps its body`);
    }
  }
});

test('retire-releases: second page of the release list is read', async () => {
  const newRelease = makeRelease({ id: 200, tag: 'v0.16.0', assets: fullAssets('0.16.0', 2000) });
  const page1Old = makeRelease({ id: 101, tag: 'v0.15.0', assets: [{ id: 1010, name: 'v15.zip', state: 'uploaded', size: 50 }] });
  const page2Old = makeRelease({ id: 102, tag: 'v0.14.0', assets: [{ id: 1020, name: 'v14.zip', state: 'uploaded', size: 50 }] });

  // Case 1: pagination via Link header
  const ghLink = createFakeGithub({
    releases: [newRelease, page1Old, page2Old],
    pages: [[newRelease, page1Old], [page2Old]],
    pageLinks: [
      `<https://api.github.com/repos/${REPO}/releases?per_page=100&page=2>; rel="next", <https://api.github.com/repos/${REPO}/releases?per_page=100&page=2>; rel="last"`,
      `<https://api.github.com/repos/${REPO}/releases?per_page=100&page=1>; rel="prev"`,
    ],
  });
  const resLink = await retireReleases({ token: TOKEN, repo: REPO, tag: 'v0.16.0', fetch: ghLink.fetch, log: () => {} });
  assert.deepEqual(resLink.failures, []);
  assert.equal(resLink.keptRelease, 'v0.15.0');
  assert.deepEqual(resLink.retiredReleases, ['v0.14.0']);
  assert.equal(resLink.deletedAssets, 1);
  assert.equal(resLink.checkedReleases, 3);
  assert.equal(ghLink.store[1].assets.length, 1);
  assert.equal(ghLink.store[2].assets.length, 0);

  // Case 2: pagination without Link header when page 1 has 100 entries
  const fillers = Array.from({ length: 98 }, (_, index) => makeRelease({ id: 300 + index, tag: `v0.15.${index + 1}`, assets: [] }));
  const ghCount = createFakeGithub({
    releases: [newRelease, page1Old, ...fillers, page2Old],
  });
  const resCount = await retireReleases({ token: TOKEN, repo: REPO, tag: 'v0.16.0', fetch: ghCount.fetch, log: () => {} });
  assert.deepEqual(resCount.failures, []);
  assert.equal(resCount.keptRelease, 'v0.15.0');
  assert.deepEqual(resCount.retiredReleases, ['v0.14.0']);
  assert.equal(resCount.deletedAssets, 1);
  assert.equal(resCount.checkedReleases, 101);
  assert.ok(ghCount.calls.some((c) => c.url === `/repos/${REPO}/releases?per_page=100&page=2`));

  // Case 3: Link header to another origin is rejected before sending token there
  const ghEvil = createFakeGithub({
    releases: [newRelease],
    pages: [[newRelease]],
    pageLinks: ['<https://evil.invalid/steal?page=2>; rel="next"'],
  });
  await assert.rejects(
    retireReleases({ token: TOKEN, repo: REPO, tag: 'v0.16.0', fetch: ghEvil.fetch, log: () => {} }),
    /different origin/,
  );
  assert.ok(!ghEvil.calls.some((c) => c.url.includes('steal')));
});

test('retire-releases: second run changes nothing', async () => {
  const gh = createFakeGithub({
    releases: [
      makeRelease({ id: 3, tag: 'v0.16.0', assets: fullAssets('0.16.0', 300) }),
      makeRelease({ id: 2, tag: 'v0.15.0', body: 'Previous notes', assets: [{ id: 201, name: 'prev.zip', state: 'uploaded', size: 100 }] }),
      makeRelease({ id: 1, tag: 'v0.14.0', body: 'Original notes', assets: [{ id: 101, name: 'old.zip', state: 'uploaded', size: 100 }] }),
    ],
  });

  const first = await retireReleases({ token: TOKEN, repo: REPO, tag: 'v0.16.0', fetch: gh.fetch, log: () => {} });
  assert.equal(first.keptRelease, 'v0.15.0');
  assert.deepEqual(first.retiredReleases, ['v0.14.0']);
  assert.equal(first.deletedAssets, 1);
  const bodyAfterFirst = gh.store[2].body;

  gh.calls.length = 0;
  const second = await retireReleases({ token: TOKEN, repo: REPO, tag: 'v0.16.0', fetch: gh.fetch, log: () => {} });
  assert.deepEqual(second.failures, []);
  assert.equal(second.keptRelease, 'v0.15.0');
  assert.deepEqual(second.retiredReleases, []);
  assert.deepEqual(second.updatedNotes, []);
  assert.equal(second.deletedAssets, 0);
  assert.deepEqual(gh.calls.filter((c) => c.method === 'PATCH' || c.method === 'DELETE'), []);
  assert.equal(gh.store[1].body, 'Previous notes');
  assert.equal(gh.store[1].assets.length, 1);
  assert.equal(gh.store[2].body, bodyAfterFirst);
});

test('retire-releases: one failed deletion does not stop the rest, 404 counts as deleted, and main exits with 1', async () => {
  const gh = createFakeGithub({
    releases: [
      makeRelease({ id: 4, tag: 'v0.16.0', assets: fullAssets('0.16.0', 400) }),
      makeRelease({ id: 3, tag: 'v0.15.5', assets: [{ id: 301, name: 'keep-me.exe', state: 'uploaded', size: 100 }] }),
      makeRelease({ id: 2, tag: 'v0.15.0', assets: [
        { id: 201, name: 'fail-me.exe', state: 'uploaded', size: 100 },
        { id: 202, name: 'still-delete.zip', state: 'uploaded', size: 100 },
      ] }),
      makeRelease({ id: 1, tag: 'v0.14.0', assets: [
        { id: 101, name: 'already-gone.tar.gz', state: 'uploaded', size: 100 },
        { id: 102, name: 'other-release.tar.gz', state: 'uploaded', size: 100 },
      ] }),
    ],
    onDelete: (assetId) => {
      if (assetId === 201) return new Response(JSON.stringify({ message: 'Internal Server Error' }), { status: 500 });
      if (assetId === 101) return new Response(JSON.stringify({ message: 'Not Found' }), { status: 404 });
      return undefined;
    },
  });

  const logs = [];
  const errors = [];
  const exitCode = await main(['--tag', 'v0.16.0'], {
    env: { GH_TOKEN: TOKEN, GH_REPO: REPO },
    fetch: gh.fetch,
    log: (m) => logs.push(m),
    error: (m) => errors.push(m),
  });

  assert.equal(exitCode, 1);
  // Kept release stays untouched; asset 202 and release v0.14.0's assets were still processed
  assert.deepEqual(gh.store[1].assets.map((a) => a.id), [301]);
  assert.deepEqual(gh.store[2].assets.map((a) => a.id), [201]);
  assert.deepEqual(gh.store[3].assets.map((a) => a.id), [101]); // 404 simulated without removing from store
  const deletedUrls = gh.calls.filter((c) => c.method === 'DELETE').map((c) => c.url);
  assert.deepEqual(deletedUrls, [
    `/repos/${REPO}/releases/assets/201`,
    `/repos/${REPO}/releases/assets/202`,
    `/repos/${REPO}/releases/assets/101`,
    `/repos/${REPO}/releases/assets/102`,
  ]);
  // Exactly one failure reported (the 500 on fail-me.exe), not the 404, and token never appears
  assert.ok(errors.some((line) => line.includes('fail-me.exe') && line.includes('HTTP 500')));
  assert.ok(!errors.some((line) => line.includes('already-gone.tar.gz')));
  assert.ok(!errors.join('\n').includes(TOKEN));
  assert.ok(!logs.join('\n').includes(TOKEN));
});

test('retire-releases: failing text change still deletes all files of that release', async () => {
  const gh = createFakeGithub({
    releases: [
      makeRelease({ id: 3, tag: 'v0.16.0', assets: fullAssets('0.16.0', 300) }),
      makeRelease({ id: 2, tag: 'v0.15.0', body: 'Previous', assets: [{ id: 201, name: 'worldfoundry-0.15.0-setup.exe', state: 'uploaded', size: 100 }] }),
      makeRelease({ id: 1, tag: 'v0.14.0', body: 'Original', assets: [
        { id: 101, name: 'worldfoundry-0.14.0-setup.exe', state: 'uploaded', size: 100 },
        { id: 102, name: 'SHA256SUMS.txt', state: 'uploaded', size: 50 },
      ] }),
    ],
    onPatch: () => new Response(JSON.stringify({ message: 'Forbidden' }), { status: 403 }),
  });

  const result = await retireReleases({ token: TOKEN, repo: REPO, tag: 'v0.16.0', fetch: gh.fetch, log: () => {} });

  assert.equal(result.keptRelease, 'v0.15.0');
  assert.deepEqual(result.updatedNotes, []);
  assert.equal(result.deletedAssets, 2);
  assert.equal(gh.store[1].assets.length, 1);
  assert.equal(gh.store[1].body, 'Previous');
  assert.deepEqual(gh.store[2].assets, []);
  assert.equal(gh.store[2].body, 'Original');
  assert.equal(result.failures.length, 1);
  assert.match(result.failures[0], /v0\.14\.0: failed to update release notes \(HTTP 403: Forbidden\)/);
});

test('retire-releases: note is not doubled when release text already starts with the warning', async () => {
  const existingNote = `${buildRetiredNote(REPO)}\n\nOriginal notes.`;
  const gh = createFakeGithub({
    releases: [
      makeRelease({ id: 3, tag: 'v0.16.0', assets: fullAssets('0.16.0', 300) }),
      makeRelease({ id: 2, tag: 'v0.15.0', body: 'Previous notes.', assets: [{ id: 201, name: 'prev.zip', state: 'uploaded', size: 50 }] }),
      makeRelease({ id: 1, tag: 'v0.14.0', body: existingNote, assets: [{ id: 101, name: 'leftover.zip', state: 'uploaded', size: 50 }] }),
    ],
  });

  const result = await retireReleases({ token: TOKEN, repo: REPO, tag: 'v0.16.0', fetch: gh.fetch, log: () => {} });

  assert.deepEqual(result.failures, []);
  assert.equal(result.keptRelease, 'v0.15.0');
  assert.deepEqual(result.updatedNotes, []);
  assert.equal(result.deletedAssets, 1);
  assert.deepEqual(gh.calls.filter((c) => c.method === 'PATCH'), []);
  assert.equal(gh.store[1].assets.length, 1);
  assert.equal(gh.store[1].body, 'Previous notes.');
  assert.equal(gh.store[2].body, existingNote);
  assert.deepEqual(gh.store[2].assets, []);
});

test('retire-releases: version before stays untouched while lower releases are removed', async () => {
  const gh = createFakeGithub({
    releases: [
      makeRelease({ id: 4, tag: 'v0.16.0', body: 'Notes 16', assets: fullAssets('0.16.0', 400) }),
      makeRelease({ id: 3, tag: 'v0.15.0', body: 'Notes 15', assets: [
        { id: 301, name: 'worldfoundry-0.15.0-setup.exe', state: 'uploaded', size: 1000 },
        { id: 302, name: 'SHA256SUMS.txt', state: 'uploaded', size: 100 },
      ] }),
      makeRelease({ id: 2, tag: 'v0.14.0', body: 'Notes 14', assets: [
        { id: 201, name: 'worldfoundry-0.14.0-setup.exe', state: 'uploaded', size: 1000 },
      ] }),
      makeRelease({ id: 1, tag: 'v0.13.0', body: 'Notes 13', assets: [
        { id: 101, name: 'worldfoundry-0.13.0-setup.exe', state: 'uploaded', size: 1000 },
      ] }),
    ],
  });

  const logs = [];
  const result = await retireReleases({ token: TOKEN, repo: REPO, tag: 'v0.16.0', fetch: gh.fetch, log: (m) => logs.push(m) });

  assert.deepEqual(result.failures, []);
  assert.equal(result.keptRelease, 'v0.15.0');
  assert.deepEqual(result.retiredReleases, ['v0.14.0', 'v0.13.0']);
  assert.equal(result.deletedAssets, 2);
  assert.equal(gh.store[1].body, 'Notes 15');
  assert.deepEqual(gh.store[1].assets.map((a) => a.id), [301, 302]);
  assert.ok(gh.store[2].body.startsWith('> **Old version'));
  assert.deepEqual(gh.store[2].assets, []);
  assert.ok(gh.store[3].body.startsWith('> **Old version'));
  assert.deepEqual(gh.store[3].assets, []);
  assert.ok(logs.some((line) => line.includes('v0.15.0')));
});

test('retire-releases: list in mixed order and version before on page 2', async () => {
  const r12 = makeRelease({ id: 12, tag: 'v0.12.0', body: 'Notes 12', assets: [{ id: 1201, name: 'v12.zip', state: 'uploaded', size: 50 }] });
  const r16 = makeRelease({ id: 16, tag: 'v0.16.0', body: 'Notes 16', assets: fullAssets('0.16.0', 1600) });
  const r14 = makeRelease({ id: 14, tag: 'v0.14.0', body: 'Notes 14', assets: [{ id: 1401, name: 'v14.zip', state: 'uploaded', size: 50 }] });
  const r13 = makeRelease({ id: 13, tag: 'v0.13.0', body: 'Notes 13', assets: [{ id: 1301, name: 'v13.zip', state: 'uploaded', size: 50 }] });
  const r15 = makeRelease({ id: 15, tag: 'v0.15.0', body: 'Notes 15', assets: [{ id: 1501, name: 'v15.zip', state: 'uploaded', size: 50 }] });
  const r11 = makeRelease({ id: 11, tag: 'v0.11.0', body: 'Notes 11', assets: [{ id: 1101, name: 'v11.zip', state: 'uploaded', size: 50 }] });

  const gh = createFakeGithub({
    releases: [r12, r16, r14, r13, r15, r11],
    pages: [[r12, r16, r14], [r13, r15, r11]],
    pageLinks: [
      `<https://api.github.com/repos/${REPO}/releases?per_page=100&page=2>; rel="next"`,
      `<https://api.github.com/repos/${REPO}/releases?per_page=100&page=1>; rel="prev"`,
    ],
  });

  const result = await retireReleases({ token: TOKEN, repo: REPO, tag: 'v0.16.0', fetch: gh.fetch, log: () => {} });

  assert.deepEqual(result.failures, []);
  assert.equal(result.keptRelease, 'v0.15.0');
  assert.deepEqual(result.retiredReleases, ['v0.12.0', 'v0.14.0', 'v0.13.0', 'v0.11.0']);
  assert.equal(result.deletedAssets, 4);

  // All pages were read before any PATCH or DELETE call
  const lastListIndex = gh.calls.map((c, i) => (c.method === 'GET' ? i : -1)).filter((i) => i !== -1).at(-1);
  const firstWriteIndex = gh.calls.findIndex((c) => c.method === 'PATCH' || c.method === 'DELETE');
  assert.ok(lastListIndex < firstWriteIndex, 'all GET calls happen before the first write');

  // v0.15.0 on page 2 stays untouched; all other older releases lose their files
  const keptEntry = gh.store.find((r) => r.tag_name === 'v0.15.0');
  assert.equal(keptEntry.body, 'Notes 15');
  assert.equal(keptEntry.assets.length, 1);
  for (const tag of ['v0.12.0', 'v0.14.0', 'v0.13.0', 'v0.11.0']) {
    const entry = gh.store.find((r) => r.tag_name === tag);
    assert.equal(entry.assets.length, 0, `${tag} lost its files`);
    assert.ok(entry.body.startsWith('> **Old version'), `${tag} got the retired note`);
  }
});

test('retire-releases: v0.10.0 counts as higher than v0.9.0', async () => {
  const gh = createFakeGithub({
    releases: [
      makeRelease({ id: 3, tag: 'v0.11.0', body: 'Notes 11', assets: fullAssets('0.11.0', 300) }),
      makeRelease({ id: 1, tag: 'v0.9.0', body: 'Notes 9', assets: [{ id: 101, name: 'v9.zip', state: 'uploaded', size: 50 }] }),
      makeRelease({ id: 2, tag: 'v0.10.0', body: 'Notes 10', assets: [{ id: 201, name: 'v10.zip', state: 'uploaded', size: 50 }] }),
    ],
  });

  const result = await retireReleases({ token: TOKEN, repo: REPO, tag: 'v0.11.0', fetch: gh.fetch, log: () => {} });

  assert.deepEqual(result.failures, []);
  assert.equal(result.keptRelease, 'v0.10.0');
  assert.deepEqual(result.retiredReleases, ['v0.9.0']);
  assert.equal(result.deletedAssets, 1);
  assert.equal(gh.store[2].body, 'Notes 10');
  assert.equal(gh.store[2].assets.length, 1);
  assert.ok(gh.store[1].body.startsWith('> **Old version'));
  assert.equal(gh.store[1].assets.length, 0);
});

test('retire-releases: higher old release without files is skipped in the choice', async () => {
  const gh = createFakeGithub({
    releases: [
      makeRelease({ id: 4, tag: 'v0.16.0', body: 'Notes 16', assets: fullAssets('0.16.0', 400) }),
      makeRelease({ id: 3, tag: 'v0.15.0', body: 'Empty 15', assets: [] }),
      makeRelease({ id: 2, tag: 'v0.14.0', body: 'Notes 14', assets: [{ id: 201, name: 'v14.zip', state: 'uploaded', size: 50 }] }),
      makeRelease({ id: 1, tag: 'v0.13.0', body: 'Notes 13', assets: [{ id: 101, name: 'v13.zip', state: 'uploaded', size: 50 }] }),
    ],
  });

  const result = await retireReleases({ token: TOKEN, repo: REPO, tag: 'v0.16.0', fetch: gh.fetch, log: () => {} });

  assert.deepEqual(result.failures, []);
  assert.equal(result.keptRelease, 'v0.14.0');
  assert.deepEqual(result.retiredReleases, ['v0.13.0']);
  assert.equal(result.deletedAssets, 1);
  assert.equal(gh.store[1].body, 'Empty 15');
  assert.equal(gh.store[2].body, 'Notes 14');
  assert.equal(gh.store[2].assets.length, 1);
  assert.ok(gh.store[3].body.startsWith('> **Old version'));
  assert.equal(gh.store[3].assets.length, 0);
});

test('retire-releases: pre-release is never the kept one', async () => {
  // Pre-releases by suffix or flag are skipped in favor of the highest final release
  const gh = createFakeGithub({
    releases: [
      makeRelease({ id: 6, tag: 'v0.16.0', assets: fullAssets('0.16.0', 600) }),
      makeRelease({ id: 5, tag: 'v0.16.0-rc.1', prerelease: true, assets: [{ id: 501, name: 'rc.zip', state: 'uploaded', size: 50 }] }),
      makeRelease({ id: 4, tag: 'v0.15.1-beta.1', prerelease: false, assets: [{ id: 401, name: 'beta.zip', state: 'uploaded', size: 50 }] }),
      makeRelease({ id: 3, tag: 'v0.15.0', prerelease: true, assets: [{ id: 301, name: 'flag-pre.zip', state: 'uploaded', size: 50 }] }),
      makeRelease({ id: 2, tag: 'v0.14.0', body: 'Final 14', assets: [{ id: 201, name: 'v14.zip', state: 'uploaded', size: 50 }] }),
      makeRelease({ id: 1, tag: 'v0.13.0', body: 'Final 13', assets: [{ id: 101, name: 'v13.zip', state: 'uploaded', size: 50 }] }),
    ],
  });

  const result = await retireReleases({ token: TOKEN, repo: REPO, tag: 'v0.16.0', fetch: gh.fetch, log: () => {} });

  assert.deepEqual(result.failures, []);
  assert.equal(result.keptRelease, 'v0.14.0');
  assert.deepEqual(result.retiredReleases, ['v0.16.0-rc.1', 'v0.15.1-beta.1', 'v0.15.0', 'v0.13.0']);
  assert.equal(result.deletedAssets, 4);
  assert.equal(gh.store[4].body, 'Final 14');
  assert.equal(gh.store[4].assets.length, 1);

  // When only pre-releases are older, none is kept and all of them are retired
  const onlyPreGh = createFakeGithub({
    releases: [
      makeRelease({ id: 3, tag: 'v0.16.0', assets: fullAssets('0.16.0', 300) }),
      makeRelease({ id: 2, tag: 'v0.16.0-rc.1', prerelease: true, assets: [{ id: 201, name: 'rc.zip', state: 'uploaded', size: 50 }] }),
      makeRelease({ id: 1, tag: 'v0.15.0', prerelease: true, assets: [{ id: 101, name: 'pre.zip', state: 'uploaded', size: 50 }] }),
    ],
  });
  const logs = [];
  const onlyPreRes = await retireReleases({ token: TOKEN, repo: REPO, tag: 'v0.16.0', fetch: onlyPreGh.fetch, log: (m) => logs.push(m) });

  assert.deepEqual(onlyPreRes.failures, []);
  assert.equal(onlyPreRes.keptRelease, null);
  assert.deepEqual(onlyPreRes.retiredReleases, ['v0.16.0-rc.1', 'v0.15.0']);
  assert.equal(onlyPreRes.deletedAssets, 2);
  assert.ok(logs.some((line) => /no previous/i.test(line)));
});

test('retire-releases: two releases in a row (0.16.0, then 0.17.0) remove v0.15.0 only the second time', async () => {
  const gh = createFakeGithub({
    releases: [
      makeRelease({ id: 3, tag: 'v0.16.0', body: 'Notes 16', assets: fullAssets('0.16.0', 300) }),
      makeRelease({ id: 2, tag: 'v0.15.0', body: 'Notes 15', assets: [
        { id: 201, name: 'worldfoundry-0.15.0-setup.exe', state: 'uploaded', size: 1000 },
        { id: 202, name: 'SHA256SUMS.txt', state: 'uploaded', size: 100 },
      ] }),
      makeRelease({ id: 1, tag: 'v0.14.0', body: 'Notes 14', assets: [
        { id: 101, name: 'worldfoundry-0.14.0-setup.exe', state: 'uploaded', size: 1000 },
      ] }),
    ],
  });

  // First release: v0.16.0 keeps v0.15.0 and retires v0.14.0
  const first = await retireReleases({ token: TOKEN, repo: REPO, tag: 'v0.16.0', fetch: gh.fetch, log: () => {} });
  assert.deepEqual(first.failures, []);
  assert.equal(first.keptRelease, 'v0.15.0');
  assert.deepEqual(first.retiredReleases, ['v0.14.0']);
  assert.equal(first.deletedAssets, 1);
  assert.equal(gh.store.find((r) => r.tag_name === 'v0.15.0').assets.length, 2);
  assert.equal(gh.store.find((r) => r.tag_name === 'v0.15.0').body, 'Notes 15');
  assert.equal(gh.store.find((r) => r.tag_name === 'v0.14.0').assets.length, 0);

  // Second release: v0.17.0 keeps v0.16.0 and now retires v0.15.0
  gh.store.unshift(makeRelease({ id: 4, tag: 'v0.17.0', body: 'Notes 17', assets: fullAssets('0.17.0', 400) }));
  const second = await retireReleases({ token: TOKEN, repo: REPO, tag: 'v0.17.0', fetch: gh.fetch, log: () => {} });
  assert.deepEqual(second.failures, []);
  assert.equal(second.keptRelease, 'v0.16.0');
  assert.deepEqual(second.retiredReleases, ['v0.15.0']);
  assert.equal(second.deletedAssets, 2);
  assert.equal(gh.store.find((r) => r.tag_name === 'v0.17.0').assets.length, 6);
  assert.equal(gh.store.find((r) => r.tag_name === 'v0.16.0').assets.length, 6);
  assert.equal(gh.store.find((r) => r.tag_name === 'v0.16.0').body, 'Notes 16');
  assert.equal(gh.store.find((r) => r.tag_name === 'v0.15.0').assets.length, 0);
  assert.ok(gh.store.find((r) => r.tag_name === 'v0.15.0').body.startsWith('> **Old version'));
});

test('retire-releases: only one old release exists: nothing is changed', async () => {
  const gh = createFakeGithub({
    releases: [
      makeRelease({ id: 2, tag: 'v0.16.0', body: 'Notes 16', assets: fullAssets('0.16.0', 200) }),
      makeRelease({ id: 1, tag: 'v0.15.0', body: 'Notes 15', assets: [
        { id: 101, name: 'worldfoundry-0.15.0-setup.exe', state: 'uploaded', size: 1000 },
        { id: 102, name: 'SHA256SUMS.txt', state: 'uploaded', size: 100 },
      ] }),
    ],
  });

  const logs = [];
  const result = await retireReleases({ token: TOKEN, repo: REPO, tag: 'v0.16.0', fetch: gh.fetch, log: (m) => logs.push(m) });

  assert.deepEqual(result.failures, []);
  assert.equal(result.keptRelease, 'v0.15.0');
  assert.deepEqual(result.retiredReleases, []);
  assert.deepEqual(result.updatedNotes, []);
  assert.equal(result.deletedAssets, 0);
  assert.deepEqual(gh.calls.filter((c) => c.method === 'PATCH' || c.method === 'DELETE'), []);
  assert.equal(gh.store[1].body, 'Notes 15');
  assert.equal(gh.store[1].assets.length, 2);
  assert.ok(logs.some((line) => line.includes('v0.15.0')));
});

test('retire-releases: helpers, GITHUB_REF_NAME fallback and input validation', async () => {
  assert.equal(parseReleaseTag('v1.2.3')?.major, 1);
  assert.deepEqual(parseReleaseTag('v1.2.3-rc.1')?.pre, ['rc', 1]);
  assert.equal(parseReleaseTag('1.2.3'), null);
  assert.equal(parseReleaseTag('v1.2.3+build'), null);

  assert.equal(prependRetiredNote('> **Old version** custom text', REPO), null);
  assert.match(prependRetiredNote('Release notes', 'other-org/other-repo'), /https:\/\/github\.com\/other-org\/other-repo\/releases\/latest/);

  const gh = createFakeGithub({
    repo: 'other-org/other-repo',
    releases: [makeRelease({ id: 1, tag: 'v1.0.0', assets: fullAssets('1.0.0', 100) })],
  });
  const code = await main([], {
    env: { GH_TOKEN: TOKEN, GH_REPO: 'other-org/other-repo', GITHUB_REF_NAME: 'v1.0.0' },
    fetch: gh.fetch,
    log: () => {},
    error: () => {},
  });
  assert.equal(code, 0);

  await assert.rejects(
    retireReleases({ token: '', repo: REPO, tag: 'v1.0.0', fetch: gh.fetch, log: () => {} }),
    /GH_TOKEN/,
  );
  await assert.rejects(
    retireReleases({ token: TOKEN, repo: '../evil', tag: 'v1.0.0', fetch: gh.fetch, log: () => {} }),
    /GH_REPO/,
  );
});
