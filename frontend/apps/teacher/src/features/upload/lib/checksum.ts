/**
 * SHA-256（小写十六进制）——docs/rebuild/10 §1.3 的 `checksum`、以及每个页图 / XObject
 * 位图在存储 key 里嵌的那一段，都由它算出来（后端 `storage_keys.xobject_key()` 的模板是
 * `documents/{id}/xobjects/{sha256}.{ext}`，见本目录 `uploadTicket.ts`）。
 *
 * 走 WebCrypto（`crypto.subtle.digest`），不是 Node 的 `crypto.createHash`——这段代码跑在
 * 浏览器里（docs/rebuild/08b §一：路径 A 的前提就是渲染与图片提取都在教师本机完成）。
 * `crypto.subtle` 只在安全上下文（https / localhost）可用，教师端本地开发恒满足。
 *
 * 三种输入都支持：`Blob`（页图 JPEG、XObject 位图——渲染与编码的产物直接是 Blob）、
 * `ArrayBuffer`（`await file.arrayBuffer()`，整份原卷）、以及任何 `BufferSource`
 * （如 `Uint8Array` 视图）。`File.arrayBuffer()` 可以安全地重复调用（docs/rebuild/10 §2.3
 * 第 1 步），所以同一份字节既算校验和、又交给 pdf.js 打开不会互相消耗。
 */

/** `sha256Hex` 接受的输入——比 `crypto.subtle.digest` 的 `BufferSource` 多一个 `Blob`。 */
export type Sha256Input = BufferSource | Blob;

function isBlob(value: Sha256Input): value is Blob {
  return typeof Blob !== "undefined" && value instanceof Blob;
}

/**
 * 算输入字节的 SHA-256，返回 64 字符的小写十六进制串。
 *
 * 不用 `[...new Uint8Array(...)]` 展开再 map——`String.fromCharCode` / 数组展开在几十 MB
 * 的对象上会额外复制一份；这里直接遍历原始字节逐个 `toString(16).padStart(2, "0")`。
 */
export async function sha256Hex(data: Sha256Input): Promise<string> {
  const bytes: BufferSource = isBlob(data) ? await data.arrayBuffer() : data;
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  const view = new Uint8Array(digest);
  let hex = "";
  for (const byte of view) {
    hex += byte.toString(16).padStart(2, "0");
  }
  return hex;
}
