// Check the container before adopting an upload. A VP8X flag alone says nothing
// about whether any frames follow, or whether a reduced-motion still can move.
export function checkWebpContainer(bytes: Uint8Array, animated: boolean) {
  const tag = (offset: number) => String.fromCharCode(...bytes.subarray(offset, offset + 4));
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const size = (offset: number) => view.getUint32(offset, true);
  if (bytes.length < 26 || tag(0) !== "RIFF" || tag(8) !== "WEBP" || size(4) !== bytes.length - 8)
    return "not_webp";
  const extended = tag(12) === "VP8X";
  if (extended && (bytes.length < 30 || size(16) !== 10)) return "not_webp";
  const flags = extended ? (bytes[20] ?? 0) : 0;
  if ((flags & 2) !== 0 && !animated) return "not_webp";
  if ((flags & 2) === 0 && animated) return "not_animated";

  let frames = 0;
  let animationHeader = false;
  let alpha = false;
  function validChunks(start: number, end: number, sequence: boolean): boolean {
    let image = false;
    for (let i = start; i < end;) {
      if (end - i < 8) return false;
      const length = size(i + 4);
      const data = i + 8;
      const next = data + length + (length & 1);
      if (next > end) return false;
      switch (tag(i)) {
        case "ANIM":
          if (!sequence || animationHeader || length !== 6) return false;
          animationHeader = true;
          break;
        case "ANMF":
          if (
            !sequence ||
            !animationHeader ||
            length < 24 ||
            !validChunks(data + 16, data + length, false)
          )
            return false;
          frames++;
          break;
        case "ALPH":
          if (sequence || image || length < 2 || !extended) return false;
          alpha = true;
          break;
        case "VP8 ":
          if (
            sequence ||
            image ||
            length <= 10 ||
            bytes[data + 3] !== 0x9d ||
            bytes[data + 4] !== 1 ||
            bytes[data + 5] !== 0x2a
          )
            return false;
          image = true;
          break;
        case "VP8L":
          if (sequence || image || length <= 5 || bytes[data] !== 0x2f) return false;
          alpha ||= (size(data + 1) & 0x10000000) !== 0;
          image = true;
          break;
        case "VP8X":
          return false;
      }
      i = next;
    }
    return sequence ? frames >= 2 : image;
  }
  if (!validChunks(extended ? 30 : 12, bytes.length, animated)) return "not_webp";
  return alpha && (!extended || (flags & 16) !== 0) ? "ok" : "opaque";
}
