import assert from 'node:assert/strict';
import test from 'node:test';
import { createIndex, deleteChunk, indexChunk, rank } from '../../plugins/imperium-tools/tools/context/ranking.mjs';

const { DatabaseSync } = process.getBuiltinModule('node:sqlite');

function openIndex(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  createIndex(db);
  return db;
}

test('finds stemmed words and substrings of mixed identifiers', (t) => {
  const db = openIndex(t);
  indexChunk(db, 1, 'The worker was retrying the request.');
  indexChunk(db, 2, 'Use TaskRunner::cache_v2.getResult.');
  indexChunk(db, 3, 'The request was aborted.');

  assert.deepEqual(rank(db, 'retries request', 10).map(({ rowid }) => rowid), [1]);
  assert.deepEqual(rank(db, 'Runner::cache_v2', 10).map(({ rowid }) => rowid), [2]);
  assert.deepEqual(rank(db, 'v2', 10).map(({ rowid }) => rowid), [2]);
});

test('fuses both matches, orders ties by rowid, and applies the requested limit', (t) => {
  const db = openIndex(t);
  indexChunk(db, 5, 'last status');
  indexChunk(db, 2, 'last status');
  indexChunk(db, 1, 'last statuses');

  const hits = rank(db, 'status', 2);
  assert.equal(hits[0].rowid, 2);
  assert.equal(hits.length, 2);
  assert.ok(hits[0].score > hits[1].score);
});

test('quotes punctuation and treats query operators as text', (t) => {
  const db = openIndex(t);
  indexChunk(db, 1, 'first "cache_v2" OR trace');
  indexChunk(db, 2, 'first "cache_v2"');

  assert.deepEqual(rank(db, '"cache_v2" OR trace', 10).map(({ rowid }) => rowid), [1]);
  assert.deepEqual(rank(db, 'first\0trace', 10).map(({ rowid }) => rowid), [1]);
  assert.deepEqual(rank(db, '::*^""', 10), []);
  assert.deepEqual(rank(db, ' \t ', 10), []);
  assert.deepEqual(rank(db, 'x'.repeat(513), 10), []);
});

test('delete clears entries from lexical and substring searches', (t) => {
  const db = openIndex(t);
  indexChunk(db, 3, 'the SignalCache class');
  assert.equal(rank(db, 'SignalCache', 10)[0].rowid, 3);
  assert.equal(rank(db, 'nalCa', 10)[0].rowid, 3);

  deleteChunk(db, 3);
  assert.deepEqual(rank(db, 'SignalCache', 10), []);
  assert.deepEqual(rank(db, 'nalCa', 10), []);
});

test('retention cutoff excludes old matches before applying candidate limits', (t) => {
  const db = openIndex(t);
  db.exec(
    'CREATE TABLE sources(id INTEGER PRIMARY KEY, time INTEGER);' +
    'CREATE TABLE chunks(rowid INTEGER PRIMARY KEY, source_id INTEGER);' +
    'INSERT INTO sources VALUES (1, 100), (2, 101);'
  );
  const insert = db.prepare('INSERT INTO chunks VALUES (?, ?)');
  for (let rowid = 1; rowid <= 150; rowid += 1) {
    insert.run(rowid, 1);
    indexChunk(db, rowid, 'cache');
  }
  insert.run(151, 2);
  indexChunk(db, 151, 'cache');
  assert.deepEqual(rank(db, 'cache', 1, 100).map(({ rowid }) => rowid), [151]);
});
