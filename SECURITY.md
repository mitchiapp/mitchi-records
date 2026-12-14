# Security

Report suspected vulnerabilities privately to [Mitchi support](mailto:hello@mitchi.app). Include the release version or commit, the affected feature, and the behavior you observed. Use a synthetic example and redact keys, record content and identifying IDs.

Run the integration as a dedicated unprivileged account with service-managed credentials and private local storage. Limit each key to the workspace or source it needs. Grant publishing only when the service is authorized to schedule. Treat SQLite state and backups as sensitive because they contain draft data and pending submission details. If a credential is exposed, stop the runner and revoke the affected credential with its issuer before resuming service.
