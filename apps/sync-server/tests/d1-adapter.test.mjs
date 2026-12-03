import { test } from 'node:test';
import assert from 'node:assert/strict';
import Sqlite from 'better-sqlite3';
import { d1Database } from '../dist/adapters/d1.js';

test('D1 single statements avoid batch envelopes and multi-statement failures remain atomic', async t => {
  const sqlite = new Sqlite(':memory:'); t.after(() => sqlite.close());
  sqlite.exec('CREATE TABLE items(id INTEGER PRIMARY KEY, name TEXT)');
  const calls = [];
  const execute = statement => ({results:sqlite.prepare(statement.sql).all(...statement.values)});
  const binding = {
    prepare(sql) { return { bind(...values) { return {
      sql, values, async all() { calls.push('all'); return execute(this); },
    }; } }; },
    async batch(statements) { calls.push('batch'); return sqlite.transaction(() => statements.map(execute))(); },
  };
  const db = d1Database(binding);
  assert.deepEqual(await db.batch([['INSERT INTO items VALUES(?,?) RETURNING id',1,'one']]),[[{id:1}]]);
  assert.deepEqual(calls,['all']); calls.length=0;
  assert.deepEqual(await db.batch([
    ['INSERT INTO items VALUES(?,?) RETURNING id',2,'two'],
    ['INSERT INTO items VALUES(?,?) RETURNING id',3,'three'],
  ]),[[{id:2}],[{id:3}]]);
  assert.deepEqual(calls,['batch']); calls.length=0;
  await assert.rejects(db.batch([
    ['INSERT INTO items VALUES(?,?) RETURNING id',4,'must roll back'],
    ['INSERT INTO items VALUES(?,?) RETURNING id',1,'duplicate'],
  ]),/UNIQUE/);
  assert.deepEqual(calls,['batch']);
  assert.equal(sqlite.prepare('SELECT count(*) AS n FROM items WHERE id=4').get().n,0);
});
