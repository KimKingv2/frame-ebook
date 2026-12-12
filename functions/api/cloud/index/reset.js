import { json, requireAuth, getDatabase, isSameOrigin, normalizePath, isWithinRoot } from "../../../_lib/common.js";

const PROVIDERS = new Set(["vps","worker","mobile","local"]);
const LIBRARIES = new Set(["books","comics"]);
const CATALOG_PROVIDER = "vps";

async function folderStateKey(library,rootPath,targetPath) {
  const input=CATALOG_PROVIDER+"\n"+library+"\n"+rootPath+"\n"+targetPath;
  const digest=new Uint8Array(await crypto.subtle.digest("SHA-256",new TextEncoder().encode(input)));
  const hex=Array.from(digest,b=>b.toString(16).padStart(2,"0")).join("");
  return "reader_scan_"+hex;
}

export async function onRequestPost({request,env}) {
  if(!isSameOrigin(request))return json({error:"不允許跨來源清空資料夾索引。"},403);
  const denied=await requireAuth(request,env);
  if(denied)return denied;
  const db=getDatabase(env);
  if(!db||typeof db.batch!=="function")return json({error:"FRAME_READER_DB 尚未綁定。"},503);
  let body;
  try{body=await request.json();}catch{return json({error:"資料夾重掃參數格式無效。"},400);}
  const provider=String(body?.provider||"");
  const library=String(body?.library||"");
  const rootPath=normalizePath(body?.rootPath||"");
  const targetPath=normalizePath(body?.targetPath||"");
  if(!PROVIDERS.has(provider)||!LIBRARIES.has(library)||!rootPath||!targetPath||
      targetPath===rootPath||!isWithinRoot(targetPath,rootPath)) {
    return json({error:"只能清空目前書庫根目錄內的指定子資料夾，不能清空整個書庫。"},400);
  }
  try {
    const prefix=targetPath+"/";
    const key=await folderStateKey(library,rootPath,targetPath);
    const results=await db.batch([
      db.prepare(
        "DELETE FROM cloud_catalog WHERE provider IN ('vps','worker','mobile','local') AND library=? AND root_path=? " +
        "AND (path=? OR substr(path,1,?)=?)"
      ).bind(library,rootPath,targetPath,prefix.length,prefix),
      db.prepare("DELETE FROM cloud_scan_state WHERE scan_key=?").bind(key)
    ]);
    return json({
      ok:true,library,rootPath,targetPath,
      deletedIndexRows:Number(results?.[0]?.meta?.changes||0),
      deletedScanStateRows:Number(results?.[1]?.meta?.changes||0),
      preserved:["original_files","reading_progress","reading_events","annotations","bookmarks","R2_cover_objects"]
    });
  } catch {
    return json({error:"清空指定資料夾的 D1 書庫索引失敗；原始書檔與個人閱讀資料未被修改。"},503);
  }
}
