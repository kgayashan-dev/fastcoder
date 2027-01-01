// Pictures of a design that the user attaches: make them small enough for a local
// model, and measure their colours, which models guess badly.

const LONGEST = 1280; // pixels. More detail makes the model slower, not better.
const THUMB = 220;

const isPicture = (file) => /^image\/(png|jpe?g|webp|gif|avif|bmp|heic)$/.test(file.type);

function drawn(image, longest, smooth = true) {
  const scale = Math.min(1, longest / Math.max(image.width, image.height));
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(image.width * scale));
  canvas.height = Math.max(1, Math.round(image.height * scale));
  const context = canvas.getContext("2d", { willReadFrequently: true });
  context.imageSmoothingEnabled = smooth;
  context.fillStyle = "#fff"; // see-through parts
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.drawImage(image, 0, 0, canvas.width, canvas.height);
  return canvas;
}

const hex = (colour) => `#${colour.map((part) => Math.round(part).toString(16).padStart(2, "0")).join("")}`;
const distance = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
const vividness = ([r, g, b]) => (Math.max(r, g, b) - Math.min(r, g, b)) / 255;

// pixels: r, g, b, a, r, g, ... Returns [["#ffffff", share], ...]: the large areas first, then the accents.
export function mainColours(pixels) {
  const buckets = new Map();
  for (let at = 0; at < pixels.length; at += 4) {
    const key = `${pixels[at] >> 3},${pixels[at + 1] >> 3},${pixels[at + 2] >> 3}`;
    const bucket = buckets.get(key) ?? { sum: [0, 0, 0], count: 0 };
    for (let part = 0; part < 3; part += 1) bucket.sum[part] += pixels[at + part];
    bucket.count += 1;
    buckets.set(key, bucket);
  }
  const total = pixels.length / 4;
  const groups = [];
  for (const { sum, count } of [...buckets.values()].sort((a, b) => b.count - a.count)) {
    const colour = sum.map((part) => part / count);
    const near = groups.find((group) => distance(group.colour, colour) < 14);
    if (near) near.count += count;
    else groups.push({ colour, count });
  }
  groups.sort((a, b) => b.count - a.count);
  const large = groups.slice(0, 5);
  const accents = groups.slice(5).filter(({ colour, count }) => vividness(colour) > 0.35 && count / total > 0.001)
    .sort((a, b) => vividness(b.colour) * Math.sqrt(b.count) - vividness(a.colour) * Math.sqrt(a.count)).slice(0, 2);
  return [...large, ...accents].map(({ colour, count }) => [hex(colour), count / total]);
}

// Returns { name, picture, thumb, colours }, or null if the file is not a picture that the browser can read.
export async function readPicture(file) {
  if (!isPicture(file)) return null;
  let image;
  try {
    image = await createImageBitmap(file);
  } catch {
    return null;
  }
  const sample = drawn(image, 400, false);
  const pixels = sample.getContext("2d").getImageData(0, 0, sample.width, sample.height).data;
  const share = (part) => (part < 0.01 ? "under 1%" : `${Math.round(part * 100)}%`);
  return {
    name: file.name || "picture.png",
    picture: drawn(image, LONGEST).toDataURL("image/jpeg", 0.88),
    thumb: drawn(image, THUMB).toDataURL("image/jpeg", 0.7),
    colours: mainColours(pixels).map(([colour, part]) => `${colour} (${share(part)})`).join(", "),
  };
}

// What the coding model gets with the request.
export const designText = (description, colours) => `The user attached a picture of a design. This is what it shows:
${description}

Colours measured in the picture, with the part of it that they cover: ${colours}

Build it with this layout, these colours and these shapes. Write your own words for what the user asks for, and don't copy the picture's brand name or logo. Use the ready-made classes where they fit. For a part that none of them fits, write styles in style.css with a new class name.`;
