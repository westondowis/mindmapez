import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { grantedCapabilities, isFullAccess, isWholeBrainGrant } from "./access.ts";
import type { PermissionFlags } from "./types.ts";

const flags = (...on: string[]): PermissionFlags => ({
  read: on.includes("read"),
  search: on.includes("search"),
  write_review: on.includes("write_review"),
  write_direct: on.includes("write_direct"),
  execute: on.includes("execute"),
});

describe("access rules", () => {
  test("a read-only whole-brain grant is whole-brain but not full access", () => {
    const grants = [{ scopeKind: "root" as const, permissions: flags("read", "search") }];
    assert.equal(isWholeBrainGrant(grants[0]), true);
    assert.equal(isFullAccess(grants), false);
  });

  test("whole brain plus any write or act is full access", () => {
    assert.equal(isFullAccess([{ scopeKind: "root", permissions: flags("read", "write_review") }]), true);
    assert.equal(isFullAccess([{ scopeKind: "root", permissions: flags("read", "write_direct") }]), true);
    assert.equal(isFullAccess([{ scopeKind: "root", permissions: flags("read", "execute") }]), true);
  });

  test("scoped grants never count as full access, even with writes", () => {
    assert.equal(isFullAccess([{ scopeKind: "branch", permissions: flags("read", "write_direct", "execute") }]), false);
    assert.equal(isFullAccess([{ scopeKind: "sector", permissions: flags("read", "write_review") }]), false);
  });

  test("no grants, or grants with no capability, are not full access", () => {
    assert.equal(isFullAccess([]), false);
    assert.equal(isFullAccess([{ scopeKind: "root", permissions: flags() }]), false);
  });

  test("granted capabilities are listed in page order, in plain words", () => {
    assert.deepEqual(grantedCapabilities({ scopeKind: "root", permissions: flags("write_direct", "read") }), ["read", "write"]);
  });
});
