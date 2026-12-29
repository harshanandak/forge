export function disablesHooks(word: string): boolean {
  return /^(?:\$env:)?(?:lefthook=(?:0|false)|husky=0|husky_skip_hooks=1|skip=.+)$/i.test(
    word,
  );
}
