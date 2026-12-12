import assert from "node:assert/strict";
import test from "node:test";
import { webcrypto } from "node:crypto";
if (!globalThis.crypto) globalThis.crypto=webcrypto;

import { onRequestPost as resetFolderIndex } from "../api/cloud/index/reset.js";
import { onRequestPost as completeScan } from "../api/cloud/index/complete.js";

function req(path,body){
  return new Request("https://frame-reader.test"+path,{
    method:"POST",
    headers:{Origin:"https://frame-reader.test","cf-access-jwt-assertion":"test","Content-Type":"application/json"},
    body:JSON.stringify(body)
  });
}
function fakeDb(){
  const statements=[];
  return {
    statements,
    prepare(sql){
      const statement={sql,params:[],bind(...values){this.params=values;return this;},async run(){return {meta:{changes:4}};}};
      statements.push(statement);return statement;
    },
    async batch(items){return items.map((_,i)=>({meta:{changes:i===0?7:1}}));}
  };
}

test("folder reset deletes only its D1 catalogue subtree and own scan cursor",async()=>{
  const db=fakeDb();
  const response=await resetFolderIndex({
    request:req("/api/cloud/index/reset",{provider:"vps",library:"books",rootPath:"/Books",targetPath:"/Books/Series A"}),
    env:{FRAME_READER_DB:db}
  });
  const data=await response.json();
  assert.equal(response.status,200);
  assert.equal(data.deletedIndexRows,7);
  assert.equal(data.deletedScanStateRows,1);
  assert.match(db.statements[0].sql,/path=\? OR substr\(path,1,\?\)=\?/);
  assert.deepEqual(db.statements[0].params,["books","/Books","/Books/Series A","/Books/Series A/".length,"/Books/Series A/"]);
  assert.match(db.statements[1].sql,/DELETE FROM cloud_scan_state WHERE scan_key=\?/);
  assert.match(String(db.statements[1].params[0]),/^reader_scan_[a-f0-9]{64}$/);
});

test("folder reset rejects the whole library root and out-of-root targets",async()=>{
  for(const targetPath of ["/Books","/Other/Series"]){
    const db=fakeDb();
    const response=await resetFolderIndex({
      request:req("/api/cloud/index/reset",{provider:"vps",library:"books",rootPath:"/Books",targetPath}),
      env:{FRAME_READER_DB:db}
    });
    assert.equal(response.status,400);
    assert.equal(db.statements.length,0);
  }
});

test("folder completion prunes stale rows only from its target subtree",async()=>{
  const db=fakeDb();
  const response=await completeScan({
    request:req("/api/cloud/index/complete",{
      provider:"vps",library:"comics",rootPath:"/Comics",targetPath:"/Comics/Series B",scanId:"scan_12345678901234567890"
    }),
    env:{FRAME_READER_DB:db}
  });
  const data=await response.json();
  assert.equal(response.status,200);
  assert.equal(data.removed,4);
  assert.equal(data.targetPath,"/Comics/Series B");
  assert.match(db.statements[0].sql,/path=\? OR substr\(path,1,\?\)=\?/);
  assert.deepEqual(db.statements[0].params,["comics","/Comics","/Comics/Series B","/Comics/Series B/".length,"/Comics/Series B/","scan_12345678901234567890"]);
});

test("folder completion rejects a path outside its selected root",async()=>{
  const db=fakeDb();
  const response=await completeScan({
    request:req("/api/cloud/index/complete",{
      provider:"vps",library:"books",rootPath:"/Books",targetPath:"/Elsewhere",scanId:"scan_12345678901234567890"
    }),
    env:{FRAME_READER_DB:db}
  });
  assert.equal(response.status,400);
  assert.equal(db.statements.length,0);
});
