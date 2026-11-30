import { describe, expect, it, vi } from "vitest";
import type { InstanceExperimentalSettings } from "@paperclipai/shared";
import {
  applyExperimentalSettingsPatch,
  assertSsoSettingsNotLockedOut,
  deriveEffectiveSso,
  instanceSettingsService,
  normalizeExperimentalSettings,
  normalizeSsoSettings,
  resolveWorktreeRunExecutionActivationState,
  SsoSettingsCorruptError,
} from "../services/instance-settings.js";

describe("instance settings service", () => {
  it("keeps Notebook off for legacy or invalid settings and round-trips explicit operator choices", () => {
    for (const stored of [undefined, null, {}, { enableApps: true },
      { enablePaperclipNotebook: "true" }, { enablePaperclipNotebook: 1 },
      { enablePaperclipNotebook: true, enableCases: "invalid" }]) {
      expect(normalizeExperimentalSettings(stored).enablePaperclipNotebook).toBe(false);
    }
    const enabled = applyExperimentalSettingsPatch({}, { enablePaperclipNotebook: true });
    const restored = normalizeExperimentalSettings(JSON.parse(JSON.stringify(enabled)));
    expect(restored).toMatchObject({ enablePaperclipNotebook: true, enableMemoryConnectors: false });
    const disabled = applyExperimentalSettingsPatch(restored, { enablePaperclipNotebook: false });
    expect(normalizeExperimentalSettings(JSON.parse(JSON.stringify(disabled))).enablePaperclipNotebook).toBe(false);
  });
  it("keeps OpenAI Dot opt-in and persists its setting independently of its prerequisites", () => {
    expect(normalizeExperimentalSettings({}).enableOpenAiDot).toBe(false);
    const enabled = applyExperimentalSettingsPatch({}, { enableOpenAiDot: true });
    expect(normalizeExperimentalSettings(JSON.parse(JSON.stringify(enabled)))).toMatchObject({
      enableOpenAiDot: true, enablePublicMcp: false,
    });
    expect(applyExperimentalSettingsPatch(enabled, { enableOpenAiDot: false }).enableOpenAiDot).toBe(false);
  });
  it("keeps chat connectors opt-in across legacy storage and patches without disabling Apps", () => {
    for (const stored of [undefined, {}, { enableApps: true }, { enableConferenceRoomChat: true }]) {
      expect(normalizeExperimentalSettings(stored).enableChatConnectors).toBe(false);
    }
    const enabled = applyExperimentalSettingsPatch({}, { enableChatConnectors: true });
    expect(normalizeExperimentalSettings(JSON.parse(JSON.stringify(enabled))).enableChatConnectors).toBe(true);
    const disabled = applyExperimentalSettingsPatch(enabled, { enableChatConnectors: false });
    expect(disabled).toMatchObject({ enableApps: true, enableChatConnectors: false });
  });
  it("keeps GitHub review bots independent across legacy normalization and persistence", () => {
    expect(normalizeExperimentalSettings({ enableChatConnectors: true })).toMatchObject({ enableChatConnectors: true, enableGitHubReviewBots: false });
    const saved = applyExperimentalSettingsPatch({}, { enableGitHubReviewBots: true });
    expect(normalizeExperimentalSettings(JSON.parse(JSON.stringify(saved)))).toMatchObject({ enableChatConnectors: false, enableGitHubReviewBots: true });
  });
  it("ignores retired experimental flags without resetting current settings", () => {
    expect(normalizeExperimentalSettings({
      enableEnvironments: true,
      enableNativeRunner: false,
      enableAiConnectionRouters: false,
      enableManagedSandboxOnly: false,
      enableIsolatedWorkspaces: true,
      enableIssuePlanDecompositions: true,
      enableExperimentalFileViewer: true,
      enableBuiltInAgents: true,
      enableGoalsSidebarLink: true,
      enableServerInfoDebugView: true,
      enablePaperclipDeveloperMode: true,
      autoRestartDevServerWhenIdle: true,
      enableWorkspaceBranchReconcileForward: true,
      enableWorkspaceDirtyQuarantineRepair: false,
      enableNewestFirstIssueThread: true,
      enablePipelines: true,
    })).toEqual({
      enableEnvironments: true,
      enableNativeRunner: false,
      enableAiConnectionRouters: false,
      enableManagedSandboxOnly: false,
      enableIsolatedWorkspaces: true,
      enableIsolatedWorkspacesByDefault: false,
      enableStreamlinedLeftNavigation: true,
      enableStreamlinedUi: true,
      enableApps: true,
    enableMcpAggregators: true,
      enableAgentChat: false,
      enablePublicMcp: false,
      enableOpenAiDot: false,
      enableMuse: false,
      enableGrokBot: false,
      enableCombinedInboxTasks: false,
      enableChatConnectors: false,
      enableGitHubReviewBots: false,
      enableMemoryConnectors: false,
      enablePaperclipNotebook: false,
      enableConferenceRoomChat: false,
      enableClassicTaskInterface: false,
      enableExternalObjects: false,
      enableSmokeLab: false,
      enableCases: false,
      enableIssuePlanDecompositions: true,
      enableExperimentalFileViewer: true,
      enableBuiltInAgents: true,
      enableBetaSkills: false,
      enableSummaries: false,
      enableStatusCards: false,
      enableBoardProposalCards: false,
      enableDecisions: false,
      enableFastResponses: false,
      enableGoalsSidebarLink: true,
      enableServerInfoDebugView: true,
      enablePaperclipDeveloperMode: true,
      enableSimplifiedEnglishInteractions: false,
      enableFirstTaskPlanProposal: false,
      autoRestartDevServerWhenIdle: true,
      enableWorkspaceBranchReconcileForward: true,
      enableWorkspaceDirtyQuarantineRepair: false,
      enableOwnerInstanceAdmin: false,
      enableSandboxDuplexBridge: false,
      enableRunnerPreviewIngress: false,
      enableWorktreeRunExecution: false,
      worktreeRunExecutionActivatedAt: null,
      worktreeRunExecutionActivationInstanceId: null,
    });
  });

  it("defaults streamlined UI on without inheriting the retired navigation preference", () => {
    expect(normalizeExperimentalSettings(undefined).enableStreamlinedUi).toBe(true);
    expect(normalizeExperimentalSettings({}).enableStreamlinedUi).toBe(true);
    expect(
      normalizeExperimentalSettings({ enableStreamlinedLeftNavigation: false }).enableStreamlinedUi,
    ).toBe(true);
    expect(normalizeExperimentalSettings({ enableStreamlinedUi: false }).enableStreamlinedUi).toBe(false);
  });

  it("keeps Apps on for empty, legacy, and explicitly disabled stored settings", () => {
    expect(normalizeExperimentalSettings(undefined).enableApps).toBe(true);
    expect(normalizeExperimentalSettings({}).enableApps).toBe(true);
    expect(normalizeExperimentalSettings({ enableCases: true }).enableApps).toBe(true);
    expect(normalizeExperimentalSettings({ enableApps: false }).enableApps).toBe(true);
  });

  it("retains the deprecated ingress key for stored-settings compatibility", () => {
    expect(
      normalizeExperimentalSettings({ enableRunnerPreviewIngress: true })
        .enableRunnerPreviewIngress,
    ).toBe(true);
  });

  it("defaults enableConferenceRoomChat to false for empty and legacy stored settings", () => {
    expect(normalizeExperimentalSettings(undefined).enableConferenceRoomChat).toBe(false);
    expect(normalizeExperimentalSettings({}).enableConferenceRoomChat).toBe(false);
    // Rows persisted before the flag existed (PAP-137) must normalize to off.
    expect(
      normalizeExperimentalSettings({ enableStreamlinedLeftNavigation: true }).enableConferenceRoomChat,
    ).toBe(false);
  });

  it("defaults enableClassicTaskInterface to false for empty and legacy stored settings", () => {
    expect(normalizeExperimentalSettings(undefined).enableClassicTaskInterface).toBe(false);
    expect(normalizeExperimentalSettings({}).enableClassicTaskInterface).toBe(false);
    // The retired enableTaskChatRedesign key must not bleed into the new flag:
    // an install that had the chat redesign ON opted into chat-style, which is
    // now the default — not into the classic view.
    expect(
      normalizeExperimentalSettings({ enableTaskChatRedesign: true }).enableClassicTaskInterface,
    ).toBe(false);
    expect(
      normalizeExperimentalSettings({ enableClassicTaskInterface: true }).enableClassicTaskInterface,
    ).toBe(true);
  });

  it("defaults enableSimplifiedEnglishInteractions to false for empty and legacy stored settings", () => {
    expect(normalizeExperimentalSettings(undefined).enableSimplifiedEnglishInteractions).toBe(false);
    expect(normalizeExperimentalSettings({}).enableSimplifiedEnglishInteractions).toBe(false);
    expect(
      normalizeExperimentalSettings({ enableStreamlinedLeftNavigation: true })
        .enableSimplifiedEnglishInteractions,
    ).toBe(false);
    expect(
      normalizeExperimentalSettings({ enableSimplifiedEnglishInteractions: true })
        .enableSimplifiedEnglishInteractions,
    ).toBe(true);
  });

  it("defaults enableSmokeLab to false for empty and legacy stored settings", () => {
    expect(normalizeExperimentalSettings(undefined).enableSmokeLab).toBe(false);
    expect(normalizeExperimentalSettings({}).enableSmokeLab).toBe(false);
    expect(
      normalizeExperimentalSettings({ enableExternalObjects: true }).enableSmokeLab,
    ).toBe(false);
  });

  it("defaults enableServerInfoDebugView to false for empty and legacy stored settings", () => {
    expect(normalizeExperimentalSettings(undefined).enableServerInfoDebugView).toBe(false);
    expect(normalizeExperimentalSettings({}).enableServerInfoDebugView).toBe(false);
    expect(
      normalizeExperimentalSettings({ autoRestartDevServerWhenIdle: true }).enableServerInfoDebugView,
    ).toBe(false);
  });

  it("defaults enablePaperclipDeveloperMode to false for empty and legacy settings", () => {
    expect(normalizeExperimentalSettings(undefined).enablePaperclipDeveloperMode).toBe(false);
    expect(normalizeExperimentalSettings({}).enablePaperclipDeveloperMode).toBe(false);
    expect(
      normalizeExperimentalSettings({ enableServerInfoDebugView: true })
        .enablePaperclipDeveloperMode,
    ).toBe(false);
  });

  it("defaults enableGoalsSidebarLink to false for empty and legacy stored settings", () => {
    expect(normalizeExperimentalSettings(undefined).enableGoalsSidebarLink).toBe(false);
    expect(normalizeExperimentalSettings({}).enableGoalsSidebarLink).toBe(false);
    expect(
      normalizeExperimentalSettings({ enableStreamlinedLeftNavigation: true }).enableGoalsSidebarLink,
    ).toBe(false);
  });

  it("defaults enableDecisions to false for empty and legacy stored settings", () => {
    expect(normalizeExperimentalSettings(undefined).enableDecisions).toBe(false);
    expect(normalizeExperimentalSettings({}).enableDecisions).toBe(false);
    expect(
      normalizeExperimentalSettings({ enableStreamlinedLeftNavigation: true }).enableDecisions,
    ).toBe(false);
  });

  it("defaults workspace branch repair settings to true for empty and legacy stored settings", () => {
    expect(normalizeExperimentalSettings(undefined).enableWorkspaceBranchReconcileForward).toBe(true);
    expect(normalizeExperimentalSettings({}).enableWorkspaceBranchReconcileForward).toBe(true);
    expect(
      normalizeExperimentalSettings({ enableExperimentalFileViewer: true })
        .enableWorkspaceBranchReconcileForward,
    ).toBe(true);
    expect(normalizeExperimentalSettings(undefined).enableWorkspaceDirtyQuarantineRepair).toBe(true);
    expect(normalizeExperimentalSettings({}).enableWorkspaceDirtyQuarantineRepair).toBe(true);
    expect(
      normalizeExperimentalSettings({ enableWorkspaceBranchReconcileForward: false })
        .enableWorkspaceDirtyQuarantineRepair,
    ).toBe(true);
  });

  it("round-trips an enableConferenceRoomChat patch through the update merge", () => {
    // updateExperimental merges `{ ...normalize(current), ...patch }` and
    // re-normalizes; emulate that to prove the flag survives the roundtrip
    // without disturbing other settings.
    const current = normalizeExperimentalSettings({});
    const enabled = normalizeExperimentalSettings({ ...current, enableConferenceRoomChat: true });
    expect(enabled.enableConferenceRoomChat).toBe(true);
    expect(enabled.enableStreamlinedLeftNavigation).toBe(true);

    const disabled = normalizeExperimentalSettings({ ...enabled, enableConferenceRoomChat: false });
    expect(disabled).toEqual(current);
  });

  it("rejects non-boolean enableConferenceRoomChat values back to the default", () => {
    expect(
      normalizeExperimentalSettings({ enableConferenceRoomChat: "yes" }).enableConferenceRoomChat,
    ).toBe(false);
  });

  it("defaults enableBuiltInAgents to false for empty and legacy stored settings", () => {
    expect(normalizeExperimentalSettings(undefined).enableBuiltInAgents).toBe(false);
    expect(normalizeExperimentalSettings({}).enableBuiltInAgents).toBe(false);
    expect(normalizeExperimentalSettings({ enableExternalObjects: true }).enableBuiltInAgents).toBe(false);
  });

  it("preserves enableBetaSkills and defaults it off for legacy stored settings", () => {
    expect(normalizeExperimentalSettings(undefined).enableBetaSkills).toBe(false);
    expect(normalizeExperimentalSettings({}).enableBetaSkills).toBe(false);
    expect(normalizeExperimentalSettings({ enableBetaSkills: true }).enableBetaSkills).toBe(true);
  });

  it("sets worktree run execution activation fields on a false to true transition", () => {
    const activatedAt = new Date("2026-07-10T12:00:00.000Z");

    const next = applyExperimentalSettingsPatch(
      { enableWorktreeRunExecution: false },
      { enableWorktreeRunExecution: true },
      {
        now: () => activatedAt,
        runtimeEnv: {
          PAPERCLIP_IN_WORKTREE: "true",
          PAPERCLIP_INSTANCE_ID: "worktree-instance",
        },
      },
    );

    expect(next.enableWorktreeRunExecution).toBe(true);
    expect(next.worktreeRunExecutionActivatedAt).toBe("2026-07-10T12:00:00.000Z");
    expect(next.worktreeRunExecutionActivationInstanceId).toBe("worktree-instance");
  });

  it("clears worktree run execution activation fields on a true to false transition", () => {
    const next = applyExperimentalSettingsPatch(
      {
        enableWorktreeRunExecution: true,
        worktreeRunExecutionActivatedAt: "2026-07-10T12:00:00.000Z",
        worktreeRunExecutionActivationInstanceId: "worktree-instance",
      },
      { enableWorktreeRunExecution: false },
      {
        runtimeEnv: {
          PAPERCLIP_IN_WORKTREE: "true",
          PAPERCLIP_INSTANCE_ID: "worktree-instance",
        },
      },
    );

    expect(next.enableWorktreeRunExecution).toBe(false);
    expect(next.worktreeRunExecutionActivatedAt).toBeNull();
    expect(next.worktreeRunExecutionActivationInstanceId).toBeNull();
  });

  it("refreshes the activation cutoff when worktree run execution is re-toggled", () => {
    const firstActivation = applyExperimentalSettingsPatch(
      { enableWorktreeRunExecution: false },
      { enableWorktreeRunExecution: true },
      {
        now: () => new Date("2026-07-10T12:00:00.000Z"),
        runtimeEnv: {
          PAPERCLIP_IN_WORKTREE: "true",
          PAPERCLIP_INSTANCE_ID: "worktree-instance",
        },
      },
    );
    const disabled = applyExperimentalSettingsPatch(
      firstActivation,
      { enableWorktreeRunExecution: false },
      {
        runtimeEnv: {
          PAPERCLIP_IN_WORKTREE: "true",
          PAPERCLIP_INSTANCE_ID: "worktree-instance",
        },
      },
    );

    const secondActivation = applyExperimentalSettingsPatch(
      disabled,
      { enableWorktreeRunExecution: true },
      {
        now: () => new Date("2026-07-10T12:05:00.000Z"),
        runtimeEnv: {
          PAPERCLIP_IN_WORKTREE: "true",
          PAPERCLIP_INSTANCE_ID: "worktree-instance",
        },
      },
    );

    expect(secondActivation.worktreeRunExecutionActivatedAt).toBe("2026-07-10T12:05:00.000Z");
    expect(secondActivation.worktreeRunExecutionActivatedAt).not.toBe(
      firstActivation.worktreeRunExecutionActivatedAt,
    );
  });

  it("strips client-supplied activation fields before applying experimental patches", () => {
    const next = applyExperimentalSettingsPatch(
      { enableWorktreeRunExecution: false },
      {
        enableWorktreeRunExecution: false,
        worktreeRunExecutionActivatedAt: "2026-07-10T12:00:00.000Z",
        worktreeRunExecutionActivationInstanceId: "copied-instance",
      },
      {
        runtimeEnv: {
          PAPERCLIP_IN_WORKTREE: "true",
          PAPERCLIP_INSTANCE_ID: "worktree-instance",
        },
      },
    );

    expect(next.worktreeRunExecutionActivatedAt).toBeNull();
    expect(next.worktreeRunExecutionActivationInstanceId).toBeNull();
  });

  it("resolves worktree run execution as armed only when the cutoff matches the current instance", async () => {
    const experimental = normalizeExperimentalSettings({
      enableWorktreeRunExecution: true,
      worktreeRunExecutionActivatedAt: "2026-07-10T12:00:00.000Z",
      worktreeRunExecutionActivationInstanceId: "worktree-instance",
    });

    await expect(
      resolveWorktreeRunExecutionActivationState({
        getExperimental: async () => experimental,
        runtimeEnv: {
          PAPERCLIP_IN_WORKTREE: "true",
          PAPERCLIP_INSTANCE_ID: "worktree-instance",
        },
      }),
    ).resolves.toEqual({
      armed: true,
      cutoff: "2026-07-10T12:00:00.000Z",
      activationInstanceId: "worktree-instance",
      reason: null,
    });
  });

  it("fails closed when worktree run execution is missing a cutoff", async () => {
    const experimental = normalizeExperimentalSettings({
      enableWorktreeRunExecution: true,
      worktreeRunExecutionActivationInstanceId: "worktree-instance",
    });

    await expect(
      resolveWorktreeRunExecutionActivationState({
        getExperimental: async () => experimental,
        runtimeEnv: {
          PAPERCLIP_IN_WORKTREE: "true",
          PAPERCLIP_INSTANCE_ID: "worktree-instance",
        },
      }),
    ).resolves.toMatchObject({
      armed: false,
      cutoff: null,
      reason: "missing_cutoff",
    });
  });

  it("fails closed when worktree run execution was activated by another instance", async () => {
    const experimental = normalizeExperimentalSettings({
      enableWorktreeRunExecution: true,
      worktreeRunExecutionActivatedAt: "2026-07-10T12:00:00.000Z",
      worktreeRunExecutionActivationInstanceId: "source-instance",
    });

    await expect(
      resolveWorktreeRunExecutionActivationState({
        getExperimental: async () => experimental,
        runtimeEnv: {
          PAPERCLIP_IN_WORKTREE: "true",
          PAPERCLIP_INSTANCE_ID: "target-instance",
        },
      }),
    ).resolves.toMatchObject({
      armed: false,
      cutoff: null,
      activationInstanceId: "source-instance",
      reason: "instance_id_mismatch",
    });
  });

  it("fails closed on settings read errors and avoids reads outside worktree runtimes", async () => {
    await expect(
      resolveWorktreeRunExecutionActivationState({
        getExperimental: async () => {
          throw new Error("settings unavailable");
        },
        runtimeEnv: {
          PAPERCLIP_IN_WORKTREE: "true",
          PAPERCLIP_INSTANCE_ID: "worktree-instance",
        },
      }),
    ).resolves.toMatchObject({
      armed: false,
      cutoff: null,
      reason: "settings_read_error",
    });

    const getExperimental = vi.fn<() => Promise<InstanceExperimentalSettings>>();
    await expect(
      resolveWorktreeRunExecutionActivationState({
        getExperimental,
        runtimeEnv: {
          PAPERCLIP_IN_WORKTREE: "false",
          PAPERCLIP_INSTANCE_ID: "worktree-instance",
        },
      }),
    ).resolves.toMatchObject({
      armed: false,
      cutoff: null,
      reason: "not_worktree_runtime",
    });
    expect(getExperimental).not.toHaveBeenCalled();
  });

});

describe("SSO settings normalization and lockout guard (TECH-4916)", () => {
  it("defaults allowedEmailDomains and disablePasswordAuth for empty/legacy stored settings", () => {
    expect(normalizeSsoSettings(undefined)).toEqual({
      enabled: false,
      providers: [],
      allowedEmailDomains: [],
      disablePasswordAuth: false,
    });
    expect(normalizeSsoSettings({})).toEqual({
      enabled: false,
      providers: [],
      allowedEmailDomains: [],
      disablePasswordAuth: false,
    });
  });

  it("normalizes and lowercases allowedEmailDomains", () => {
    expect(
      normalizeSsoSettings({ allowedEmailDomains: ["RedesignHealth.com", " partner.example "] })
        .allowedEmailDomains,
    ).toEqual(["redesignhealth.com", "partner.example"]);
  });

  it("allows disablePasswordAuth=false regardless of provider configuration", () => {
    expect(() =>
      assertSsoSettingsNotLockedOut({
        enabled: false,
        providers: [],
        allowedEmailDomains: [],
        disablePasswordAuth: false,
      }),
    ).not.toThrow();
  });

  it("rejects disablePasswordAuth=true when SSO is not enabled with a configured provider", () => {
    expect(() =>
      assertSsoSettingsNotLockedOut({
        enabled: false,
        providers: [],
        allowedEmailDomains: [],
        disablePasswordAuth: true,
      }),
    ).toThrow(/requires SSO to be enabled/i);

    expect(() =>
      assertSsoSettingsNotLockedOut({
        enabled: true,
        providers: [],
        allowedEmailDomains: [],
        disablePasswordAuth: true,
      }),
    ).toThrow(/requires SSO to be enabled/i);
  });

  it("allows disablePasswordAuth=true once SSO is enabled with at least one provider", () => {
    expect(() =>
      assertSsoSettingsNotLockedOut({
        enabled: true,
        providers: [
          {
            providerId: "okta",
            type: "okta",
            clientId: "client",
            clientSecret: "secret",
            issuer: "https://example.okta.com",
          },
        ],
        allowedEmailDomains: [],
        disablePasswordAuth: true,
      }),
    ).not.toThrow();
  });
});

describe("getSsoReadOnly (public sso-providers endpoint, TECH-4916 finding #3)", () => {
  function createSelectOnlyDb(row: unknown | null) {
    const insert = vi.fn(() => {
      throw new Error("getSsoReadOnly must not write the instance_settings row");
    });
    const select = vi.fn(() => ({
      from: () => ({
        where: () => Promise.resolve(row ? [row] : []),
      }),
    }));
    return { select, insert } as any;
  }

  it("returns default SSO settings without inserting a row when none exists yet", async () => {
    const db = createSelectOnlyDb(null);
    const svc = instanceSettingsService(db);

    const result = await svc.getSsoReadOnly();

    expect(result).toEqual({
      enabled: false,
      providers: [],
      allowedEmailDomains: [],
      disablePasswordAuth: false,
    });
    expect(db.insert).not.toHaveBeenCalled();
  });

  it("reads the existing SSO settings without writing anything", async () => {
    const db = createSelectOnlyDb({
      id: "row-1",
      sso: { enabled: true, disablePasswordAuth: true, allowedEmailDomains: ["redesignhealth.com"] },
    });
    const svc = instanceSettingsService(db);

    const result = await svc.getSsoReadOnly();

    expect(result.enabled).toBe(true);
    expect(result.disablePasswordAuth).toBe(true);
    expect(result.allowedEmailDomains).toEqual(["redesignhealth.com"]);
    expect(db.insert).not.toHaveBeenCalled();
  });

  it("differs from getSso only in that it never creates the settings row", async () => {
    const db = createSelectOnlyDb(null);
    const svc = instanceSettingsService(db);

    // getSso's getOrCreateRow would call db.insert() when no row exists;
    // confirm that path is reachable on this mock (i.e. the mock isn't
    // accidentally making both methods equivalent) by asserting it throws.
    await expect(svc.getSso()).rejects.toThrow(/must not write/);
  });
});

const DB_PROVIDER = {
  providerId: "okta",
  type: "okta" as const,
  clientId: "db-client",
  clientSecret: "db-secret",
  issuer: "https://db.okta.com",
};

const ENV_PROVIDER = {
  providerId: "env-keycloak",
  type: "keycloak" as const,
  clientId: "env-client",
  clientSecret: "env-secret",
  issuer: "https://env.keycloak.example",
};

describe("normalizeSsoSettings malformed storage (TECH-4916 finding #4)", () => {
  it("throws SsoSettingsCorruptError instead of silently returning all-defaults", () => {
    // A malformed provider entry (missing required fields) fails schema
    // validation on the whole `sso` blob.
    expect(() => normalizeSsoSettings({ providers: [{ providerId: "broken" }] })).toThrow(
      SsoSettingsCorruptError,
    );
  });

  it("does not relax allowedEmailDomains or disablePasswordAuth on the way to throwing", () => {
    // Regression guard for the specific failure mode called out in the
    // review: previously this returned { enabled: false, providers: [],
    // allowedEmailDomains: [], disablePasswordAuth: false } -- silently
    // clearing the allowlist and re-enabling password auth. Confirm no
    // value is returned at all; the caller must handle the throw.
    let thrown: unknown;
    try {
      normalizeSsoSettings({ allowedEmailDomains: [123] });
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(SsoSettingsCorruptError);
  });

  it("still returns healthy defaults for a genuinely empty/legacy row (not corrupt)", () => {
    expect(() => normalizeSsoSettings(undefined)).not.toThrow();
    expect(() => normalizeSsoSettings({})).not.toThrow();
  });

  it("propagates out of getSso/getSsoReadOnly/get so callers can't accidentally serve stale settings", async () => {
    const corruptRow = { id: "row-1", sso: { providers: [{ providerId: "broken" }] } };
    const select = vi.fn(() => ({
      from: () => ({ where: () => Promise.resolve([corruptRow]) }),
    }));
    const db = { select, insert: vi.fn() } as any;
    const svc = instanceSettingsService(db);

    await expect(svc.getSso()).rejects.toThrow(SsoSettingsCorruptError);
    await expect(svc.getSsoReadOnly()).rejects.toThrow(SsoSettingsCorruptError);
    await expect(svc.get()).rejects.toThrow(SsoSettingsCorruptError);
  });
});

describe("deriveEffectiveSso (TECH-4916 findings #1 and #2)", () => {
  it("uses DB providers and DB security controls once SSO is enabled with a provider configured", () => {
    const result = deriveEffectiveSso(
      {
        enabled: true,
        providers: [DB_PROVIDER],
        allowedEmailDomains: ["redesignhealth.com"],
        disablePasswordAuth: true,
      },
      [ENV_PROVIDER],
    );

    expect(result).toEqual({
      providers: [DB_PROVIDER],
      allowedEmailDomains: ["redesignhealth.com"],
      disablePasswordAuth: true,
    });
  });

  it("falls back to env providers -- and clears DB-only security controls -- when SSO is disabled", () => {
    // This is the regression at the heart of findings #1/#2: saving settings
    // with `enabled: false` (or merely never having enabled DB SSO) must not
    // drop env-configured providers from the live auth config.
    const result = deriveEffectiveSso(
      {
        enabled: false,
        providers: [],
        allowedEmailDomains: ["redesignhealth.com"],
        disablePasswordAuth: true,
      },
      [ENV_PROVIDER],
    );

    expect(result).toEqual({
      providers: [ENV_PROVIDER],
      allowedEmailDomains: [],
      disablePasswordAuth: false,
    });
  });

  it("falls back to env providers when SSO is enabled but has no DB providers configured", () => {
    const result = deriveEffectiveSso(
      { enabled: true, providers: [], allowedEmailDomains: [], disablePasswordAuth: false },
      [ENV_PROVIDER],
    );

    expect(result.providers).toEqual([ENV_PROVIDER]);
  });

  it("returns no providers when neither DB nor env has any configured", () => {
    const result = deriveEffectiveSso(
      { enabled: false, providers: [], allowedEmailDomains: [], disablePasswordAuth: false },
      [],
    );

    expect(result.providers).toEqual([]);
  });
});

describe("instanceSettingsService readOptions", () => {
  it("supports readOptions.db on getExperimental and getSso", async () => {
    const defaultSvc = instanceSettingsService({} as any);
    const mockRow = {
      id: "test-row",
      singletonKey: "default",
      defaultEnvironmentId: null,
      general: { censorUsernameInLogs: true },
      experimental: { enableAgentChat: true },
      sso: {},
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    const runner = {
      select: vi.fn(() => ({
        from: () => ({
          where: () => ({
            then: (resolve: (rows: unknown[]) => unknown) => resolve([mockRow]),
          }),
        }),
      })),
      insert: vi.fn(),
      update: vi.fn(),
    } as any;

    const experimental = await defaultSvc.getExperimental({ db: runner });
    expect(experimental.enableAgentChat).toBe(true);

    const general = await defaultSvc.getGeneral({ db: runner });
    expect(general.censorUsernameInLogs).toBe(true);

    const sso = await defaultSvc.getSso({ db: runner });
    expect(sso.enabled).toBe(false);
  });
});
