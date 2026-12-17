export function clsx(...args: any[]) {
  return args.flat(Infinity).filter(Boolean).join(" ");
}
