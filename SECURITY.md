# Security Policy

Report suspected vulnerabilities privately through https://doimus.com/support. Please do not open a public
issue for a security problem.

- Security model and disclosure terms: https://doimus.com/security

We support coordinated disclosure and ask for a reasonable window — generally up to 90 days —
before details are published. There is no paid bug bounty at this time.

## What this plugin holds

- The **LAN key** of each configured gateway, as entered in the plugin settings. It is
  declared `format: "password"` in `config.schema.json`, so the hub redacts it from every
  API response and WebSocket event, and it is stored in the hub's own encrypted config.
- The plugin makes no outbound internet request. All traffic is UDP on your own network
  (port 9898 to the gateway, and a multicast listener on 224.0.0.50:9898 / 224.0.0.50:4321
  for discovery).
- The LAN key is only ever used locally: it derives the per-write authentication key that
  the gateway requires, and is never sent anywhere else.
