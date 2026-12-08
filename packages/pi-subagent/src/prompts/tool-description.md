Run one subagent and return its final answer. The agent has its own context. It does not see this conversation, AGENTS.md, skills, or other agents' results, and it cannot ask questions.
Put the goal, the scope as paths, and what to report in `prompt`. Start many agents in one script with `Promise.allSettled`, not `Promise.all`: one failure would end the script and cancel the agents that still run.
Keep only what you need from each result.
