import { isNdjsonContentType } from "./ndjson.js";

export const CAS_READ_HEADER = "x-objydb-cas";
export const CAS_CONDITION_HEADER = "x-objydb-if-version";
export const OBJECT_VERSION_HEADER = "x-objydb-version";

export function objectCasRequest(req, node, supported = false) {
  const read = req.headers[CAS_READ_HEADER];
  const version = req.headers[CAS_CONDITION_HEADER];
  if (read === undefined && version === undefined) return null;
  const reject = (message) => { throw Object.assign(new Error(message), { status: 400 }); };
  if (!supported || isNdjsonContentType(req.headers["content-type"])) reject("CAS is supported only on single-object GET, PUT, PATCH and DELETE routes");
  if (node.writeMode !== "primary") reject("CAS requires cluster.writeMode primary");
  if (req.method === "GET") {
    if (read !== "1" || version !== undefined) reject("CAS reads require X-ObjyDB-CAS: 1 without a write condition");
    return { read: true };
  }
  if (read !== undefined || typeof version !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(version)) {
    reject("CAS writes require X-ObjyDB-If-Version with an object version token");
  }
  return { conditions: [{ database: req.params.database, collection: req.params.collection, id: req.params.id, version }] };
}

export function objectVersionHeaders(req, headers) {
  if (!req.cas || req.method === "DELETE") return undefined;
  const version = headers?.[OBJECT_VERSION_HEADER] || req.cas.version;
  if (!version) throw Object.assign(new Error("CAS response is missing its object version"), { status: 503 });
  return { [OBJECT_VERSION_HEADER]: version };
}
