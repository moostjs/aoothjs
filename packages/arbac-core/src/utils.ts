export function arbacPatternToRegex(input: string): RegExp {
  let pattern = input.replace(/[$()+\-./?[\\\]^{|}]/gu, "\\$&");
  pattern = pattern.replace(/\*\*/gu, "⁑");
  pattern = pattern.replace(/\*/gu, "[^.]*");
  pattern = pattern.replace(/⁑/gu, ".*");
  // `s`: a line break is a character like any other, as in `[^.]`
  return new RegExp(`^${pattern}$`, "s");
}
