const linear = byte => {
  const channel = byte / 255
  return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4
}

const byte = channel => Math.round(255 * (channel <= 0.0031308
  ? 12.92 * channel : 1.055 * channel ** (1 / 2.4) - 0.055))

// Linear sRGB and Oklab matrices from https://bottosson.github.io/posts/oklab/
export function toOklch(rgb) {
  const [r, g, b] = rgb.map(linear)
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b)
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b)
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b)
  const lightness = 0.2104542553 * l + 0.7936177850 * m - 0.0040720468 * s
  const a = 1.9779984951 * l - 2.4285922050 * m + 0.4505937099 * s
  const yellow = 0.0259040371 * l + 0.7827717662 * m - 0.8086757660 * s
  return [lightness, Math.hypot(a, yellow), Math.atan2(yellow, a)]
}

function fromOklch(lightness, chroma, hue) {
  const a = chroma * Math.cos(hue)
  const b = chroma * Math.sin(hue)
  const l = (lightness + 0.3963377774 * a + 0.2158037573 * b) ** 3
  const m = (lightness - 0.1055613458 * a - 0.0638541728 * b) ** 3
  const s = (lightness - 0.0894841775 * a - 1.2914855480 * b) ** 3
  return [
    4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.7076147010 * s,
  ]
}

const inGamut = rgb => rgb.every(value => value >= -1e-7 && value <= 1 + 1e-7)

// Keep the passing endpoint, including when rounding to bytes gives several equal candidates.
function boundary(failing, passing, test) {
  for (let step = 0; step < 22; step++) {
    const middle = (failing + passing) / 2
    if (test(middle)) passing = middle
    else failing = middle
  }
  return passing
}

export function gamutMappedRgb(lightness, chroma, hue) {
  const rgb = fromOklch(lightness, chroma, hue)
  const mapped = inGamut(rgb) ? rgb : fromOklch(lightness,
    boundary(chroma, 0, value => inGamut(fromOklch(lightness, value, hue))), hue)
  return mapped.map(value => byte(Math.max(0, Math.min(1, value))))
}

export function luminance([r, g, b]) {
  return 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b)
}

export function contrastRatio(first, second) {
  const a = luminance(first)
  const b = luminance(second)
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05)
}

export function composite(rgb, opacity, background) {
  return rgb.map((channel, index) => Math.round(channel * opacity + background[index] * (1 - opacity)))
}

export function darkPaint(rgb, backgrounds = [], minimum = 0, opacity = 1) {
  const [lightness, chroma, hue] = toOklch(rgb)
  const target = 0.21 + 0.75 * (1 - lightness)
  const at = value => gamutMappedRgb(value, chroma, hue)
  const initial = at(target)
  const effective = (color, background) => opacity === 1 ? color : composite(color, opacity, background)
  if (backgrounds.every(bg => contrastRatio(effective(initial, bg), bg) >= minimum)) return initial

  // Each background excludes a band of lightness. Intersect the passing intervals
  // so a border can meet the threshold against both its fill and its surroundings.
  let candidates = [[0, 1]]
  for (const bg of backgrounds) {
    const lum = luminance(bg)
    const passes = (value, lighter) => {
      const color = effective(at(value), bg)
      return (lighter ? luminance(color) >= lum : luminance(color) <= lum) && contrastRatio(color, bg) >= minimum
    }
    const ranges = []
    if (passes(0, false)) ranges.push([0, boundary(1, 0, value => passes(value, false))])
    if (passes(1, true)) ranges.push([boundary(0, 1, value => passes(value, true)), 1])
    candidates = candidates.flatMap(([low, high]) => ranges.map(([start, end]) =>
      [Math.max(low, start), Math.min(high, end)]).filter(([start, end]) => start <= end))
  }
  const nearest = candidates.map(([low, high]) => Math.max(low, Math.min(high, target)))
    .sort((a, b) => Math.abs(a - target) - Math.abs(b - target))
    .map(at)
    .find(color => backgrounds.every(bg => contrastRatio(effective(color, bg), bg) >= minimum))
  return nearest ?? initial
}
