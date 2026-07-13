import { lookup } from "node:dns/promises";
import { isIP } from "node:net";

export const IMAGE_MIME_TYPES = new Set(["image/png", "image/jpeg", "image/webp"]);
export const MAX_GENERATED_IMAGE_BYTES = 20 * 1024 * 1024;

function mimeFromValue(value, fallback = "image/png") {
  return IMAGE_MIME_TYPES.has(value || "") ? value : fallback;
}

function dataUrlFromBase64(value, mimeType = "image/png") {
  const clean = typeof value === "string" ? value.replace(/\s/g, "") : "";
  return clean ? `data:${mimeType};base64,${clean}` : null;
}

function isLikelyBase64Image(value) {
  return typeof value === "string" && value.length > 200 && /^[A-Za-z0-9+/=\r\n]+$/.test(value);
}

function pushCandidate(output, value) {
  if (value && !output.includes(value) && output.length < 16) output.push(value);
}

function addImageReference(value, output, { allowRemote = false } = {}) {
  if (typeof value !== "string") return;
  if (/^data:image\/(?:png|jpeg|webp);base64,/i.test(value)) {
    pushCandidate(output, value);
    return;
  }
  if (allowRemote && /^https:\/\//i.test(value)) pushCandidate(output, value);
}

export function collectImageCandidates(value, output = [], seen = new Set(), allowRemoteString = false) {
  if (!value || output.length >= 16) return output;
  if (typeof value === "string") {
    addImageReference(value, output, { allowRemote: allowRemoteString });
    for (const match of value.matchAll(/data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/=\r\n]+/gi)) {
      pushCandidate(output, match[0]);
    }
    return output;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectImageCandidates(item, output, seen, allowRemoteString);
    return output;
  }
  if (typeof value !== "object" || seen.has(value)) return output;
  seen.add(value);

  const mimeType = mimeFromValue(value.mime_type || value.mimeType || value.media_type || value.mediaType);
  for (const key of ["b64_json", "base64_json", "image_base64", "imageBase64", "base64", "b64"]) {
    if (typeof value[key] === "string") pushCandidate(output, dataUrlFromBase64(value[key], mimeType));
  }
  for (const key of ["data", "result", "image"]) {
    if (isLikelyBase64Image(value[key])) pushCandidate(output, dataUrlFromBase64(value[key], mimeType));
  }
  if (typeof value.data === "string" && /^image\//.test(value.type || value.media_type || value.mime_type || "")) {
    pushCandidate(output, dataUrlFromBase64(value.data, mimeFromValue(value.type || value.media_type || value.mime_type)));
  }

  addImageReference(value.url, output, { allowRemote: true });
  addImageReference(value.image_url, output, { allowRemote: true });
  addImageReference(value.image_url?.url, output, { allowRemote: true });
  if (value.source?.data && /^image\//.test(value.source?.media_type || "")) {
    pushCandidate(output, dataUrlFromBase64(value.source.data, value.source.media_type));
  }

  const remoteContainers = new Set(["images", "image", "image_url", "output_image", "generated_image"]);
  for (const key of ["choices", "message", "data", "images", "content", "text", "image", "image_url", "output", "outputs", "output_image", "generated_image", "result", "results", "response"]) {
    if (value[key] && !(typeof value[key] === "string" && ["data", "image", "result"].includes(key))) {
      collectImageCandidates(value[key], output, seen, remoteContainers.has(key));
    }
  }
  return output;
}

export function uniqueImages(images) {
  return [...new Set(images.filter(Boolean))];
}

function ipv4ToNumber(value) {
  return value.split(".").reduce((total, part) => (total << 8) + Number(part), 0) >>> 0;
}

function ipv4InCidr(value, base, bits) {
  const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
  return (ipv4ToNumber(value) & mask) === (ipv4ToNumber(base) & mask);
}

export function isPrivateIpAddress(value) {
  const version = isIP(value);
  if (version === 4) {
    return [
      ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8],
      ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24],
      ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24],
      ["224.0.0.0", 4], ["240.0.0.0", 4],
    ].some(([base, bits]) => ipv4InCidr(value, base, bits));
  }
  if (version === 6) {
    const normalized = value.toLowerCase();
    if (normalized === "::" || normalized === "::1") return true;
    if (normalized.startsWith("fc") || normalized.startsWith("fd") || normalized.startsWith("fe8") || normalized.startsWith("fe9") || normalized.startsWith("fea") || normalized.startsWith("feb") || normalized.startsWith("ff")) return true;
    if (normalized.startsWith("2001:db8:")) return true;
    const mappedDecimal = normalized.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    if (mappedDecimal) return isPrivateIpAddress(mappedDecimal[1]);
    const mappedHex = normalized.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
    if (mappedHex) {
      const high = Number.parseInt(mappedHex[1], 16);
      const low = Number.parseInt(mappedHex[2], 16);
      return isPrivateIpAddress(`${high >>> 8}.${high & 255}.${low >>> 8}.${low & 255}`);
    }
    return false;
  }
  return true;
}

export async function assertSafeRemoteImageUrl(value, lookupImpl = lookup) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error("Provider returned an invalid image URL");
  }
  if (url.protocol !== "https:" || url.port && url.port !== "443" || url.username || url.password) {
    throw new Error("Provider image URL must use public HTTPS");
  }

  const hostname = url.hostname.replace(/^\[|\]$/g, "");
  if (isIP(hostname)) {
    if (isPrivateIpAddress(hostname)) throw new Error("Provider image URL resolves to a private network");
    return url;
  }
  const addresses = await lookupImpl(hostname, { all: true, verbatim: true });
  if (!addresses?.length || addresses.some(({ address }) => isPrivateIpAddress(address))) {
    throw new Error("Provider image URL resolves to a private network");
  }
  return url;
}

async function fetchSafeImageResponse(value, signal, fetchImpl, lookupImpl) {
  let url = await assertSafeRemoteImageUrl(value, lookupImpl);
  for (let redirects = 0; redirects <= 3; redirects += 1) {
    const response = await fetchImpl(url, { signal, redirect: "manual" });
    if (response.status < 300 || response.status >= 400) return response;
    const location = response.headers.get("location");
    if (!location || redirects === 3) throw new Error("Generated image download redirected too many times");
    url = await assertSafeRemoteImageUrl(new URL(location, url).toString(), lookupImpl);
  }
  throw new Error("Generated image download failed");
}

async function readBodyWithLimit(response, maxBytes) {
  const declaredLength = Number(response.headers.get("content-length") || 0);
  if (declaredLength > maxBytes) throw new Error("Generated image exceeds 20 MB");
  if (!response.body) throw new Error("Generated image response was empty");

  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      throw new Error("Generated image exceeds 20 MB");
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks, total);
}

export async function readImage(value, signal, {
  fetchImpl = fetch,
  lookupImpl = lookup,
  maxBytes = MAX_GENERATED_IMAGE_BYTES,
} = {}) {
  const match = value.match(/^data:(image\/(?:png|jpeg|webp));base64,([\s\S]+)$/);
  if (match) {
    if (match[2].length > Math.ceil(maxBytes * 4 / 3) + 4) throw new Error("Generated image exceeds 20 MB");
    const bytes = Buffer.from(match[2], "base64");
    if (bytes.length > maxBytes) throw new Error("Generated image exceeds 20 MB");
    return { mimeType: match[1], bytes };
  }

  const response = await fetchSafeImageResponse(value, signal, fetchImpl, lookupImpl);
  if (!response.ok) throw new Error(`Generated image download failed (${response.status})`);
  const mimeType = response.headers.get("content-type")?.split(";")[0]?.toLowerCase();
  if (!IMAGE_MIME_TYPES.has(mimeType)) throw new Error("Provider returned an unsupported image format");
  return { mimeType, bytes: await readBodyWithLimit(response, maxBytes) };
}
