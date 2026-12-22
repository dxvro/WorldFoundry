#!/usr/bin/env node
// Removes the downloadable files of older GitHub releases after a new final release is published,
// keeping the newest version and the previous final release with files available for download.
// The release notes, Git tags and source code stay; a short warning is put in front of each retired release's notes.
//
//   GH_TOKEN=... GH_REPO=dxvro/WorldFoundry GITHUB_REF_NAME=v0.16.0 node scripts/retire-releases.mjs
//   GH_TOKEN=... GH_REPO=dxvro/WorldFoundry node scripts/retire-releases.mjs --tag v0.16.0
//
// Safety: deletes nothing and exits with an error unless the new release exists, is neither a draft nor a
// pre-release, and has all six expected files completely uploaded (state "uploaded", size > 0).
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { compareSemver, parseSemver } from '../installer/common/updater.mjs';

export const DEFAULT_API_BASE = 'https://api.github.com';
export const PER_PAGE = 100;
export const MAX_PAGES = 100;
export const REQUEST_TIMEOUT_MS = 30_000;
export const RETIRED_NOTE_PREFIX = '> **Old version';
const USER_AGENT = 'WorldFoundry-Release-Retire';
const REPO_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

const HELP = `Usage: node scripts/retire-releases.mjs [--tag vX.Y.Z] [--repo owner/name]

Environment variables:
  GH_TOKEN          GitHub token with contents:write permission (required; never printed)
  GH_REPO           Repository as owner/name (required unless --repo is given)
  GITHUB_REF_NAME   Tag of the new release, e.g. v0.16.0 (used when --tag is omitted)
`;

export function redactToken(text, token) {
  const value = String(text);
  return typeof token === 'string' && token !== '' ? value.split(token).join('[REDACTED]') : value;
}

export function validateRepo(repo) {
  if (typeof repo !== 'string' || !REPO_PATTERN.test(repo) || repo.split('/').some((part) => part === '.' || part === '..')) {
    throw new Error('GH_REPO is missing or invalid (expected "owner/name").');
  }
  return repo;
}

// Valid release tags have the form vX.Y.Z or vX.Y.Z-<prerelease> (no whitespace, no build metadata).
export function parseReleaseTag(tag) {
  if (typeof tag !== 'string' || !tag.startsWith('v') || tag !== tag.trim() || tag.includes('+')) return null;
  return parseSemver(tag);
}

export function expectedReleaseAssets(version) {
  return [
    `worldfoundry-${version}-setup.exe`,
    `worldfoundry-${version}-win-x64.zip`,
    `worldfoundry-${version}-linux-x64.tar.gz`,
    `worldfoundry-${version}-linux-arm64.tar.gz`,
    'SHA256SUMS.txt',
    'SHA256SUMS.txt.sig',
  ];
}

export function buildRetiredNote(repo) {
  validateRepo(repo);
  return `> **Old version, no longer available for download.** It has known security holes. Please use the [latest version](https://github.com/${repo}/releases/latest). Installed versions can still update themselves under **System > Updates**.`;
}

// Returns the updated release body with the note in front, or null when the note is already there.
export function prependRetiredNote(body, repo) {
  const current = typeof body === 'string' ? body : '';
  if (current.trimStart().startsWith(RETIRED_NOTE_PREFIX)) return null;
  const note = buildRetiredNote(repo);
  return current.trim() === '' ? `${note}\n` : `${note}\n\n${current}`;
}

export function verifyNewRelease(release, tag) {
  if (release === null || typeof release !== 'object') {
    throw new Error(`Release "${tag}" returned an invalid response. Refusing to retire older releases.`);
  }
  if (release.tag_name !== tag) {
    throw new Error(`Expected release tag "${tag}", got "${String(release.tag_name ?? '')}". Refusing to retire older releases.`);
  }
  if (release.draft === true) {
    throw new Error(`Release "${tag}" is a draft. Refusing to retire older releases.`);
  }
  if (release.prerelease === true) {
    throw new Error(`Release "${tag}" is a pre-release. Refusing to retire older releases.`);
  }
  const version = tag.slice(1);
  const assets = Array.isArray(release.assets) ? release.assets : [];
  const problems = [];
  for (const name of expectedReleaseAssets(version)) {
    const matches = assets.filter((asset) => asset?.name === name);
    if (matches.length === 0) {
      problems.push(`${name} (missing)`);
    } else if (!matches.some((asset) => asset?.state === 'uploaded' && typeof asset?.size === 'number' && asset.size > 0)) {
      const sample = matches[0];
      problems.push(`${name} (state: ${String(sample?.state ?? 'unknown')}, size: ${String(sample?.size ?? 'unknown')})`);
    }
  }
  if (problems.length > 0) {
    throw new Error(`Release "${tag}" is incomplete: ${problems.join(', ')}. Refusing to retire older releases.`);
  }
}

export function isOlderRelease(release, targetVersion) {
  if (release === null || typeof release !== 'object' || release.draft === true) return false;
  const parsed = parseReleaseTag(release.tag_name);
  return parsed !== null && compareSemver(parsed, targetVersion) < 0;
}

// Finds the highest final, non-draft release strictly lower than targetVersion that still has at least one file.
export function findPreviousRelease(releases, targetVersion) {
  let best = null;
  let bestVersion = null;
  for (const release of releases) {
    if (release === null || typeof release !== 'object') continue;
    if (release.draft === true || release.prerelease === true) continue;
    const assets = Array.isArray(release.assets) ? release.assets : [];
    if (assets.length === 0) continue;
    const parsed = parseReleaseTag(release.tag_name);
    if (parsed === null || parsed.pre.length > 0) continue;
    if (compareSemver(parsed, targetVersion) >= 0) continue;
    if (bestVersion === null || compareSemver(parsed, bestVersion) > 0) {
      best = release;
      bestVersion = parsed;
    }
  }
  return best;
}

export function parseNextLink(linkHeader, expectedOrigin) {
  if (typeof linkHeader !== 'string' || linkHeader.trim() === '') return null;
  for (const part of linkHeader.split(',')) {
    const urlMatch = /<([^>]+)>/.exec(part);
    if (urlMatch === null) continue;
    if (!/;\s*rel=(?:"next"|next)(?:\s*;|\s*$)/i.test(part)) continue;
    const parsed = new URL(urlMatch[1]);
    if (parsed.origin !== expectedOrigin) {
      throw new Error(`Refusing to follow pagination link to a different origin (${parsed.origin}).`);
    }
    return parsed.href;
  }
  return null;
}

function githubHeaders(token, hasBody = false) {
  const headers = {
    accept: 'application/vnd.github+json',
    authorization: `Bearer ${token}`,
    'user-agent': USER_AGENT,
    'x-github-api-version': '2022-11-28',
  };
  if (hasBody) headers['content-type'] = 'application/json';
  return headers;
}

async function fetchWithTimeout(fetchImpl, url, init, token, timeoutMs = REQUEST_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error(`Request timed out after ${timeoutMs} ms`)), timeoutMs);
  try {
    return await fetchImpl(url, { ...init, signal: controller.signal });
  } catch (err) {
    throw new Error(redactToken(err instanceof Error ? err.message : err, token));
  } finally {
    clearTimeout(timer);
  }
}

async function describeResponseError(response, token) {
  let detail = '';
  try {
    const text = await response.text();
    if (text.trim() !== '') {
      try {
        const parsed = JSON.parse(text);
        detail = typeof parsed?.message === 'string' ? parsed.message : text.slice(0, 200);
      } catch {
        detail = text.slice(0, 200);
      }
    }
  } catch {
    // ignore body read errors
  }
  const summary = detail === '' ? `HTTP ${response.status}` : `HTTP ${response.status}: ${detail}`;
  return redactToken(summary, token);
}

export async function listAllReleases({ repo, token, apiBase = DEFAULT_API_BASE, fetch: fetchImpl = globalThis.fetch, timeoutMs = REQUEST_TIMEOUT_MS }) {
  const base = String(apiBase).replace(/\/+$/, '');
  const baseOrigin = new URL(base).origin;
  const all = [];
  let page = 1;
  let nextUrl = `${base}/repos/${repo}/releases?per_page=${PER_PAGE}&page=1`;

  for (let count = 0; count < MAX_PAGES; count += 1) {
    const response = await fetchWithTimeout(fetchImpl, nextUrl, { method: 'GET', headers: githubHeaders(token) }, token, timeoutMs);
    if (!response.ok) {
      throw new Error(`Failed to list releases (page ${page}): ${await describeResponseError(response, token)}`);
    }
    const items = await response.json();
    if (!Array.isArray(items)) {
      throw new Error('GitHub returned an unexpected release list.');
    }
    all.push(...items);

    const linkHeader = response.headers?.get?.('link') ?? null;
    if (linkHeader !== null) {
      const linkNext = parseNextLink(linkHeader, baseOrigin);
      if (linkNext === null) return all;
      nextUrl = linkNext;
      page += 1;
    } else if (items.length < PER_PAGE) {
      return all;
    } else {
      page += 1;
      nextUrl = `${base}/repos/${repo}/releases?per_page=${PER_PAGE}&page=${page}`;
    }
  }
  throw new Error(`Exceeded maximum of ${MAX_PAGES} release pages.`);
}

export async function retireReleases({
  token,
  repo,
  tag,
  fetch: fetchImpl = globalThis.fetch,
  apiBase = DEFAULT_API_BASE,
  log = console.log,
  timeoutMs = REQUEST_TIMEOUT_MS,
}) {
  if (typeof token !== 'string' || token.trim() === '') {
    throw new Error('GH_TOKEN is missing.');
  }
  validateRepo(repo);
  if (typeof tag !== 'string' || tag.trim() === '') {
    throw new Error('Release tag is missing (set GITHUB_REF_NAME or pass --tag).');
  }
  const targetVersion = parseReleaseTag(tag);
  if (targetVersion === null) {
    throw new Error(`Tag "${tag}" is not a valid version vX.Y.Z.`);
  }
  if (targetVersion.pre.length > 0) {
    throw new Error(`Tag "${tag}" is a pre-release. Refusing to retire older releases.`);
  }

  const base = String(apiBase).replace(/\/+$/, '');
  new URL(base);

  const tagUrl = `${base}/repos/${repo}/releases/tags/${encodeURIComponent(tag)}`;
  const tagResponse = await fetchWithTimeout(fetchImpl, tagUrl, { method: 'GET', headers: githubHeaders(token) }, token, timeoutMs);
  if (tagResponse.status === 404) {
    throw new Error(`Release "${tag}" was not found on GitHub (or is still a draft). Refusing to retire older releases.`);
  }
  if (!tagResponse.ok) {
    throw new Error(`Failed to load release "${tag}": ${await describeResponseError(tagResponse, token)}`);
  }
  const currentRelease = await tagResponse.json();
  verifyNewRelease(currentRelease, tag);
  log(`Verified release ${tag}: published with all 6 files uploaded.`);

  const releases = await listAllReleases({ repo, token, apiBase: base, fetch: fetchImpl, timeoutMs });
  const uniqueReleases = [];
  const seenIds = new Set();
  for (const release of releases) {
    if (release?.id !== undefined && currentRelease.id !== undefined && release.id === currentRelease.id) continue;
    if (Number.isSafeInteger(release?.id) && release.id > 0) {
      if (seenIds.has(release.id)) continue;
      seenIds.add(release.id);
    }
    uniqueReleases.push(release);
  }

  const kept = findPreviousRelease(uniqueReleases, targetVersion);
  const keptRelease = kept?.tag_name ?? null;
  if (keptRelease !== null) {
    log(`Keeping previous release ${keptRelease} available for download.`);
  } else {
    log('No previous final release with files found to keep.');
  }

  const retiredReleases = [];
  const updatedNotes = [];
  let deletedAssets = 0;
  const failures = [];

  for (const release of uniqueReleases) {
    if (release === kept) continue;
    if (!isOlderRelease(release, targetVersion)) continue;

    const assets = Array.isArray(release.assets) ? release.assets : [];
    if (assets.length === 0) continue;

    retiredReleases.push(release.tag_name);

    const updatedBody = prependRetiredNote(release.body, repo);
    if (updatedBody !== null) {
      if (!Number.isSafeInteger(release.id) || release.id <= 0) {
        failures.push(`${release.tag_name}: cannot update release notes (invalid release id)`);
      } else {
        try {
          const patchResponse = await fetchWithTimeout(
            fetchImpl,
            `${base}/repos/${repo}/releases/${release.id}`,
            {
              method: 'PATCH',
              headers: githubHeaders(token, true),
              body: JSON.stringify({ body: updatedBody }),
            },
            token,
            timeoutMs,
          );
          if (!patchResponse.ok) {
            failures.push(`${release.tag_name}: failed to update release notes (${await describeResponseError(patchResponse, token)})`);
          } else {
            updatedNotes.push(release.tag_name);
          }
        } catch (err) {
          failures.push(`${release.tag_name}: failed to update release notes (${redactToken(err instanceof Error ? err.message : err, token)})`);
        }
      }
    }

    for (const asset of assets) {
      const assetName = typeof asset?.name === 'string' ? asset.name : String(asset?.id ?? 'unknown');
      if (!Number.isSafeInteger(asset?.id) || asset.id <= 0) {
        failures.push(`${release.tag_name}: cannot delete "${assetName}" (invalid asset id)`);
        continue;
      }
      try {
        const deleteResponse = await fetchWithTimeout(
          fetchImpl,
          `${base}/repos/${repo}/releases/assets/${asset.id}`,
          {
            method: 'DELETE',
            headers: githubHeaders(token),
          },
          token,
          timeoutMs,
        );
        if (deleteResponse.status === 404 || deleteResponse.ok) {
          deletedAssets += 1;
        } else {
          failures.push(`${release.tag_name}: failed to delete "${assetName}" (${await describeResponseError(deleteResponse, token)})`);
        }
      } catch (err) {
        failures.push(`${release.tag_name}: failed to delete "${assetName}" (${redactToken(err instanceof Error ? err.message : err, token)})`);
      }
    }
  }

  if (retiredReleases.length === 0) {
    log('No older releases with files to retire. Nothing changed.');
  } else {
    log(`Processed ${retiredReleases.length} older release(s): updated ${updatedNotes.length} note(s), deleted ${deletedAssets} file(s).`);
  }

  return {
    tag,
    keptRelease,
    checkedReleases: releases.length,
    retiredReleases,
    updatedNotes,
    deletedAssets,
    failures,
  };
}

export async function main(argv, { env = process.env, fetch: fetchImpl = globalThis.fetch, log = console.log, error = console.error } = {}) {
  const { values } = parseArgs({
    args: argv,
    options: {
      tag: { type: 'string' },
      repo: { type: 'string' },
      help: { type: 'boolean', short: 'h', default: false },
    },
    strict: true,
  });
  if (values.help) {
    log(HELP);
    return 0;
  }
  const token = env.GH_TOKEN;
  const repo = values.repo ?? env.GH_REPO;
  const tag = values.tag ?? env.GITHUB_REF_NAME;
  const result = await retireReleases({ token, repo, tag, fetch: fetchImpl, log });
  if (result.failures.length > 0) {
    error(`Completed with ${result.failures.length} failure(s):`);
    for (const failure of result.failures) error(`  - ${redactToken(failure, token)}`);
    return 1;
  }
  return 0;
}

if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (err) => {
      console.error(`Error: ${redactToken(err instanceof Error ? err.message : err, process.env.GH_TOKEN)}`);
      process.exit(1);
    },
  );
}
