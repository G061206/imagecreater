import test from "node:test";
import assert from "node:assert/strict";
import { assertSafeRemoteImageUrl, collectImageCandidates, isPrivateIpAddress, readImage } from "../src/image-source.js";

test("provider text cannot turn an arbitrary URL into an image download", () => {
  const candidates = collectImageCandidates({ content: "open https://127.0.0.1/private.png" });
  assert.deepEqual(candidates, []);
});

test("explicit image URL fields accept only HTTPS candidates", () => {
  assert.deepEqual(collectImageCandidates({ image_url: { url: "https://cdn.example/image.png" } }), ["https://cdn.example/image.png"]);
  assert.deepEqual(collectImageCandidates({ image_url: { url: "http://cdn.example/image.png" } }), []);
});

test("private and reserved IP ranges are rejected", () => {
  for (const address of ["127.0.0.1", "10.1.2.3", "169.254.169.254", "192.168.1.2", "::1", "fd00::1", "::ffff:7f00:1", "2001:db8::1"]) {
    assert.equal(isPrivateIpAddress(address), true, address);
  }
  assert.equal(isPrivateIpAddress("8.8.8.8"), false);
});

test("remote image URLs require public HTTPS", async () => {
  await assert.rejects(assertSafeRemoteImageUrl("http://example.com/image.png"), /public HTTPS/);
  await assert.rejects(assertSafeRemoteImageUrl("https://127.0.0.1/image.png"), /private network/);
  const url = await assertSafeRemoteImageUrl("https://images.example/image.png", async () => [{ address: "8.8.8.8", family: 4 }]);
  assert.equal(url.hostname, "images.example");
});

test("remote image downloads are streamed and size-limited", async () => {
  const lookupImpl = async () => [{ address: "8.8.8.8", family: 4 }];
  const ok = await readImage("https://images.example/image.png", undefined, {
    lookupImpl,
    fetchImpl: async () => new Response(new Uint8Array([1, 2, 3]), {
      status: 200,
      headers: { "content-type": "image/png", "content-length": "3" },
    }),
    maxBytes: 3,
  });
  assert.equal(ok.mimeType, "image/png");
  assert.deepEqual([...ok.bytes], [1, 2, 3]);

  await assert.rejects(readImage("https://images.example/large.png", undefined, {
    lookupImpl,
    fetchImpl: async () => new Response(new Uint8Array([1]), {
      status: 200,
      headers: { "content-type": "image/png", "content-length": "4" },
    }),
    maxBytes: 3,
  }), /exceeds 20 MB/);
});
