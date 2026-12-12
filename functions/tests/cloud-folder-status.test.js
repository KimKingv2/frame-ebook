import assert from "node:assert/strict";
import test from "node:test";
import { onRequestGet } from "../api/cloud/folder-status.js";

function request(query) {
  return new Request("https://frame-reader.test/api/cloud/folder-status?" + new URLSearchParams(query), {
    headers: { "cf-access-jwt-assertion": "test" }
  });
}
function fakeDb(rows) {
  const statements=[];
  return {
    statements,
    prepare(sql) {
      const statement={
        sql,params:[],
        bind(...params){this.params=params;return this;},
        async all(){return {results:rows};}
      };
      statements.push(statement);
      return statement;
    }
  };
}

test("folder status identifies folders with indexed supported books", async () => {
  const db=fakeDb([
    {path:"/Books/Series A/01.epub"},
    {path:"/Books/Series A/bonus/02.epub"},
    {path:"/Books/Series B/03.epub"},
    {path:"/Books/loose.epub"}
  ]);
  const response=await onRequestGet({
    request:request({provider:"local",library:"books",root_path:"/Books",path:"/Books"}),
    env:{FRAME_READER_DB:db}
  });
  const data=await response.json();
  assert.equal(response.status,200);
  assert.deepEqual(data.indexedFolders,["/Books/Series A","/Books/Series B"]);
  assert.match(db.statements[0].sql,/provider IN \('vps','worker','mobile','local'\)/);
  assert.match(db.statements[0].sql,/is_dir=0 AND format IN \('EPUB'\)/);
});

test("comic folder status counts CBZ and EPUB indexes", async () => {
  const db=fakeDb([
    {path:"/Comics/Series A/01.cbz"},
    {path:"/Comics/Series A/metadata.txt"},
    {path:"/Comics/Series B/02.epub"}
  ]);
  const response=await onRequestGet({
    request:request({provider:"vps",library:"comics",root_path:"/Comics",path:"/Comics"}),
    env:{FRAME_READER_DB:db}
  });
  const data=await response.json();
  assert.equal(response.status,200);
  assert.deepEqual(data.indexedFolders,["/Comics/Series A","/Comics/Series B"]);
  assert.match(db.statements[0].sql,/format IN \('EPUB','CBZ'\)/);
});

test("folder status rejects a path outside the configured root", async () => {
  const db=fakeDb([]);
  const response=await onRequestGet({
    request:request({provider:"vps",library:"comics",root_path:"/Comics",path:"/Elsewhere"}),
    env:{FRAME_READER_DB:db}
  });
  assert.equal(response.status,400);
  assert.equal(db.statements.length,0);
});
