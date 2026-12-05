---
name: dsh-superagent-spec-design
description: Develop a requirement into an OpenSpec-style capability delta with independently verifiable scenarios.
---

Read the original request, the most recently delivered document, any reviewed handback, and the repository's existing OpenSpec requirements before drafting. Follow the repository's OpenSpec conventions when they are present.

Choose a single capability and state its purpose and boundaries. Express changed behavior as added or modified requirements. Under each requirement, include a concrete scenario with WHEN and THEN clauses. Cover normal behavior, relevant failure paths and the common requirement to fix severe security defects introduced by the change.

Put pending product choices into the original Issue with spec.ask when a short reply suffices. Submit the actual candidate text for document review when the proposer needs to edit or compare alternatives. Treat the received document revision and the answer to an assigned question as inputs on resumption.

After a documented handback, use the current receipt to distinguish edits by the reviewer from existing requirements. When the reviewed version settles all choices, report spec.finalize-reviewed with the receipt ID and fingerprint supplied in the assignment. The orchestrator delivers that exact revision to development.

Submit the document path, content, scope, business rules and acceptance criteria with spec.submit. Identify material changes to scope, rules or acceptance criteria and the version used as the comparison baseline. Give a specific rationale for automatic finalization or editorial classification. Stop after handing the assignment back.
