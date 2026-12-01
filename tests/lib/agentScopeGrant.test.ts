// SPDX-License-Identifier: AGPL-3.0-only
//
// The grant vocabulary the host and the WebView share (myne#82). Two things are
// pinned here: the scope key each shape produces, which is the dependency key
// the strip's preview effect re-fires on, and the mapping from a widening
// request to the grant it would add. Both are places where a fifth shape could
// be added on one side and silently fall through on the other.
import { describe, expect, it } from "vitest";

import {
  grantForScopeRequest,
  scopeKey,
  type ScopeGrant,
  type ScopeRequest,
} from "../../src/lib/agent-protocol";

const TEMPLATE_ID = "0198c0de-0000-7000-8000-000000000000";

describe("scopeKey", () => {
  it("gives every shape a key distinct from every other shape", () => {
    const grants: ScopeGrant[] = [
      { kind: "notes", value: ["a"] },
      { kind: "folder", value: "Projects" },
      { kind: "vault" },
      { kind: "templates", value: [TEMPLATE_ID] },
      { kind: "allTemplates" },
    ];
    const keys = grants.map(scopeKey);
    expect(new Set(keys).size, `keys collide: ${keys.join(", ")}`).toBe(
      grants.length,
    );
  });

  it("keeps a template grant and a note grant apart even for one id", () => {
    // The whole point of the pair: the same id means a different permission
    // when it is a template grant, so the key must not merge them.
    expect(scopeKey({ kind: "templates", value: [TEMPLATE_ID] })).not.toBe(
      scopeKey({ kind: "notes", value: [TEMPLATE_ID] }),
    );
  });

  it("is stable across rebuilds of the same grant", () => {
    expect(scopeKey({ kind: "templates", value: [TEMPLATE_ID] })).toBe(
      scopeKey({ kind: "templates", value: [TEMPLATE_ID] }),
    );
  });
});

describe("grantForScopeRequest", () => {
  it("maps a folder request to a folder grant", () => {
    expect(grantForScopeRequest({ kind: "folder", folder: "Projects" })).toEqual({
      kind: "folder",
      value: "Projects",
    });
  });

  it("maps a resolved template request to the one-id pick, never the wide spelling", () => {
    expect(
      grantForScopeRequest({ kind: "template", id: TEMPLATE_ID, title: "Weekly" }),
    ).toEqual({ kind: "templates", value: [TEMPLATE_ID] });
  });

  it("maps the wide request to every template", () => {
    const request: ScopeRequest = { kind: "allTemplates" };
    expect(grantForScopeRequest(request)).toEqual({ kind: "allTemplates" });
  });
});
