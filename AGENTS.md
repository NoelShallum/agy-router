# AGY Router maintenance

AGY Router launches the official Antigravity CLI with a session-scoped loopback
router. External routes use the OpenAI Chat Completions protocol. Keep the CLI
and router independently testable, and keep installation scoped to the user.

- Keep provider credentials in environment variables. Model files hold variable
  names and routing metadata. The launcher passes its session token to the CLI.
- Bind the gateway to loopback and verify its bearer token before reading a
  request body. Forward prompts only to an explicitly configured endpoint.
- Preserve Google's models and tier settings in signed-in sessions. Relay
  native request credentials only to the corresponding Google origin and
  authenticate external requests with the configured provider's key.
- Keep model discovery, streaming, and tools compatible with the official CLI.
  Run `npm test` for local fixtures and use `AGY_ROUTER_TEST_BIN` for the CLI
  integration check. Fixture checks use local mock providers.
- Keep the README, installer, and GitHub metadata focused on setting up models
  for Antigravity.
