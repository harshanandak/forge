const agentRunnerVariables = ["CLAUDECODE", "REPL_ID"];

export function withoutAgentRunnerVariables(): NodeJS.ProcessEnv {
  return Object.fromEntries(
    Object.entries(process.env).filter(
      ([name]) => !agentRunnerVariables.includes(name),
    ),
  );
}
