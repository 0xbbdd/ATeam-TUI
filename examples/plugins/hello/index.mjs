export function activate(ctx) {
  ctx.register({
    kind: "panel",
    id: "hello-panel",
    title: "Hello Plugin",
    location: "right",
    render: () => "Hello from a local ATeam plugin."
  });

  ctx.register({
    kind: "command",
    id: "hello",
    name: "hello-plugin",
    description: "Run the example plugin command",
    execute: (input) => `Hello${input ? `, ${input}` : ""}!`
  });

  ctx.register({
    kind: "hook",
    id: "hello-goal-hook",
    event: "tui/goal.submitted",
    handler: (payload) => payload
  });

  return () => {
    // Optional teardown. Contributions are removed by the registry first.
  };
}
