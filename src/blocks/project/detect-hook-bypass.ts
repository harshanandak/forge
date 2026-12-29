export function disablesHooks(word: string): boolean {
  return /^(?:\$env:)?(?:husky=0|husky_skip_hooks=1|skip=.+)$/i.test(word);
}
