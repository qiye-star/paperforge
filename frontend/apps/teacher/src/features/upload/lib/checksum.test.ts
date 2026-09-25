/**
 * `sha256Hex` 的已知向量测试——值来自 NIST 的 SHA-256 标准测试向量（FIPS 180-4 示例），
 * 不依赖任何实现自身算出来的数。
 *
 * 跑在 vitest 的默认 node 环境：`crypto.subtle` 与 `Blob`/`FormData` 在 Node ≥20 都是全局
 * 可用的（Node 24 实测），因此这个纯函数不需要 jsdom/happy-dom。
 */
import { describe, expect, it } from "vitest";

import { sha256Hex } from "./checksum";

/** `sha256("")`——空输入的 SHA-256。 */
const SHA256_EMPTY = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
/** `sha256("abc")`——FIPS 180-4 附录 B 的示例向量。 */
const SHA256_ABC = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";

describe("sha256Hex", () => {
  it("空输入的摘要与标准向量一致", async () => {
    expect(await sha256Hex(new Uint8Array(0))).toBe(SHA256_EMPTY);
  });

  it('"abc" 的摘要与 FIPS 180-4 示例一致', async () => {
    expect(await sha256Hex(new TextEncoder().encode("abc"))).toBe(SHA256_ABC);
  });

  it("ArrayBuffer / Uint8Array / Blob 三种输入对同一份字节给出同一个摘要", async () => {
    const bytes = new TextEncoder().encode("abc");
    // 复制一份独立 buffer，避免把同一个底层 ArrayBuffer 传进三种视图时互相干扰。
    const buffer = bytes.buffer.slice(0);
    const fromArrayBuffer = await sha256Hex(buffer);
    const fromView = await sha256Hex(new Uint8Array(buffer));
    const fromBlob = await sha256Hex(new Blob(["abc"]));

    expect(fromArrayBuffer).toBe(SHA256_ABC);
    expect(fromView).toBe(SHA256_ABC);
    expect(fromBlob).toBe(SHA256_ABC);
  });

  it("摘要恒为 64 个字符的小写十六进制", async () => {
    const hex = await sha256Hex(new TextEncoder().encode("2020答案"));
    expect(hex).toMatch(/^[0-9a-f]{64}$/);
  });
});
