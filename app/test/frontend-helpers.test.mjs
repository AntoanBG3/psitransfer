import { test } from 'node:test';
import assert from 'node:assert/strict';
import { getPreviewType, extractSidFromPathname } from '../src/common/previewType.js';
import { disambiguateFileNames } from '../src/common/fileNames.js';

test('getPreviewType does not treat OpenXML Office files as text', () => {
  const max = 2 * 1024 * 1024;
  assert.equal(getPreviewType({
    size: 10000,
    metadata: {
      name: 'deck.pptx',
      type: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    },
  }, max), false);
  assert.equal(getPreviewType({
    size: 10000,
    metadata: {
      name: 'doc.docx',
      type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    },
  }, max), false);
  assert.equal(getPreviewType({
    size: 10000,
    metadata: {
      name: 'sheet.xlsx',
      type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    },
  }, max), false);

  // Genuine text/xml/json/svg still preview properly
  assert.equal(getPreviewType({
    size: 1024,
    metadata: { name: 'logo.svg', type: 'image/svg+xml' },
  }, max), 'image');
  assert.equal(getPreviewType({
    size: 1024,
    metadata: { name: 'feed.xml', type: 'application/xml' },
  }, max), 'text');
  assert.equal(getPreviewType({
    size: 1024,
    metadata: { name: 'config.json', type: 'application/json' },
  }, max), 'text');
  assert.equal(getPreviewType({
    size: 1024,
    metadata: { name: 'notes.md', type: 'application/octet-stream' },
  }, max), 'text');
  assert.equal(getPreviewType({
    size: 1024,
    metadata: { name: 'secret.txt', type: 'text/plain', retention: 'one-time' },
  }, max), false);
});

test('extractSidFromPathname handles trailing slashes and subpaths', () => {
  assert.equal(extractSidFromPathname('/abc123def456'), 'abc123def456');
  assert.equal(extractSidFromPathname('/abc123def456/'), 'abc123def456');
  assert.equal(extractSidFromPathname('/psi/abc123def456///'), 'abc123def456');
  assert.equal(extractSidFromPathname('/'), '');
});

test('disambiguateFileNames resolves duplicate filenames from dropped folders into safe flat names', () => {
  // Unique files keep their original names
  assert.deepEqual(
    disambiguateFileNames([], [
      { name: 'a.txt', fullPath: '/folder/a.txt' },
      { name: 'b.txt', fullPath: '/folder/b.txt' },
    ]),
    ['a.txt', 'b.txt']
  );

  // Duplicate filenames across subfolders get flattened folder prefixes without slashes
  assert.deepEqual(
    disambiguateFileNames([], [
      { name: 'report.pdf', fullPath: '/2025/q1/report.pdf' },
      { name: 'report.pdf', fullPath: '/2025/q2/report.pdf' },
    ]),
    ['2025 - q1 - report.pdf', '2025 - q2 - report.pdf']
  );

  // Same name without folder path gets numeric suffix
  assert.deepEqual(
    disambiguateFileNames(['photo.jpg'], [
      { name: 'photo.jpg' },
      { name: 'photo.jpg' },
    ]),
    ['photo (2).jpg', 'photo (3).jpg']
  );
});
