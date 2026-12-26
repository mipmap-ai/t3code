import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { connectionDiagnosisText } from "@t3tools/client-runtime/connection";
import { enabledEnvironmentIds } from "@t3tools/client-runtime/state/connections";
import { T3UIKit } from "app-t3uikit";
import * as Atom from "effect/reactivity/Atom";
import { msg } from "gt-i18n";
import { useMemo, useState } from "react";
import { Platform } from "nitro-ui-core";
import { renderRoot, Text, View, ViewController } from "nitro-ui-renderer";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import { useNetworkPath } from "../../platform/deviceSignals.ts";
import { copyText, openUrl, t3Platform } from "../../platform/native.ts";
import { environmentCatalog, environmentPresentations } from "../../state/environments.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { workspaceStateAtom } from "../../state/threadList.ts";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useTheme, type Theme } from "../../ui/theme.ts";
import { reconnectEnvironment } from "../settings/EnvironmentRows.tsx";
import { connectionState } from "../settings/environmentStatus.ts";
import {
  deriveWorkspaceConnectionRecovery,
  TAILSCALE_ANDROID_PACKAGE,
  TAILSCALE_IOS_URL,
  type ConnectionRecoveryModel,
  type RecoveryAction,
  type RecoveryEnvironmentInput,
  type RecoveryNodeTone,
} from "./connectionRecovery.ts";

interface RecoverySheetSession {
  readonly session: number;
  readonly onOpenEnvironments: () => void;
}

const recoverySheetAtom = Atom.make<RecoverySheetSession | null>(null).pipe(Atom.keepAlive);

let sheet: ViewController | undefined;
let native: T3UIKit | undefined;
let nextSession = 0;
const uikit = () => (native ??= new T3UIKit());

const recoveryEnvironmentsAtom = Atom.make((get): ReadonlyArray<RecoveryEnvironmentInput> => {
  const catalog = get(environmentCatalog.catalogValueAtom);
  const items: Array<RecoveryEnvironmentInput> = [];
  for (const environmentId of enabledEnvironmentIds(catalog)) {
    const presentation = get(environmentPresentations.presentationAtom(environmentId));
    if (presentation === null) continue;
    const state = connectionState(get(environmentCatalog.stateAtom(environmentId)));
    items.push({ presentation, state });
  }
  return items;
}).pipe(Atom.withLabel("nitro:recovery-environments"));

export function useWorkspaceConnectionRecovery(): ConnectionRecoveryModel | null {
  const m = useMessages();
  const workspaceState = useAtomValue(workspaceStateAtom);
  const environments = useAtomValue(recoveryEnvironmentsAtom);
  const networkPath = useNetworkPath();
  const platform = Platform.OS === "android" ? "android" : "ios";
  return useMemo(
    () =>
      deriveWorkspaceConnectionRecovery({
        workspaceState,
        environments,
        networkPath,
        platform,
        clientVersion: t3Platform().appVersion(),
        resolve: m,
      }),
    [workspaceState, environments, networkPath, platform, m],
  );
}

export function openConnectionRecoverySheet(input: {
  readonly onOpenEnvironments: () => void;
}): void {
  const session = ++nextSession;
  appAtomRegistry.set(recoverySheetAtom, {
    session,
    onOpenEnvironments: input.onOpenEnvironments,
  });
  if (sheet === undefined) {
    sheet = new ViewController();
    renderRoot(
      <RegistryContext.Provider value={appAtomRegistry}>
        <ConnectionRecoverySheetHost />
      </RegistryContext.Provider>,
      sheet,
    );
  }
  uikit().presentSheet(
    sheet,
    mNow(msg("Connection check")),
    "",
    () => {},
    () => {
      if (appAtomRegistry.get(recoverySheetAtom)?.session === session) {
        appAtomRegistry.set(recoverySheetAtom, null);
      }
    },
  );
}

function dismissRecoverySheet(session: number): void {
  if (appAtomRegistry.get(recoverySheetAtom)?.session !== session) return;
  appAtomRegistry.set(recoverySheetAtom, null);
  uikit().dismissSheet();
}

async function runRecoveryAction(
  action: RecoveryAction,
  recovery: ConnectionRecoveryModel,
  session: RecoverySheetSession,
): Promise<void> {
  switch (action.kind) {
    case "open-tailscale": {
      if (Platform.OS === "android") {
        const opened = await t3Platform().openAppByPackage(TAILSCALE_ANDROID_PACKAGE);
        if (!opened) {
          const openedVpn = await t3Platform().openVpnSettings();
          if (!openedVpn) t3Platform().openAppSettings();
        }
      } else {
        const opened = await t3Platform().openURL(TAILSCALE_IOS_URL);
        if (!opened) t3Platform().openAppSettings();
      }
      return;
    }
    case "open-vpn-settings": {
      const opened = await t3Platform().openVpnSettings();
      if (!opened) t3Platform().openAppSettings();
      return;
    }
    case "retry": {
      reconnectEnvironment(recovery.environmentId);
      return;
    }
    case "open-environments": {
      dismissRecoverySheet(session.session);
      session.onOpenEnvironments();
      return;
    }
  }
}

function nodeToneColor(theme: Theme, tone: RecoveryNodeTone): string {
  switch (tone) {
    case "ok":
      return theme.online;
    case "warning":
      return theme.warning;
    case "danger":
      return theme.danger;
    case "muted":
      return theme.muted;
  }
}

function ActionButton(props: {
  readonly icon: string;
  readonly label: string;
  readonly primary?: boolean;
  readonly onPress: () => void;
}) {
  const theme = useTheme();
  const primary = props.primary === true;
  const foreground = primary ? theme.primaryForeground : theme.secondaryButtonForeground;
  return (
    <Pressable
      onPress={props.onPress}
      layout={{
        minHeight: primary ? 46 : 40,
        flexDirection: "row",
        alignItems: "center",
        justifyContent: "center",
        gap: 8,
        paddingLeft: 16,
        paddingRight: 16,
      }}
      style={{
        background: primary ? theme.primary : theme.secondaryButton,
        cornerRadius: 14,
      }}
    >
      <Icon name={props.icon} size={15} color={foreground} />
      <Text fontSize={primary ? 15 : 14} fontWeight="semibold" color={foreground}>
        {props.label}
      </Text>
    </Pressable>
  );
}

function ConnectionRecoverySheetHost() {
  const theme = useTheme();
  const m = useMessages();
  const activeSession = useAtomValue(recoverySheetAtom);
  const recovery = useWorkspaceConnectionRecovery();
  const [showDetails, setShowDetails] = useState(false);

  if (activeSession === null) {
    return <View layout={{ flex: 1 }} style={{ background: theme.screen }} />;
  }

  if (recovery === null) {
    return (
      <ScrollPage
        background={theme.screen}
        paddingHorizontal={20}
        paddingTop={20}
        paddingBottom={20}
        gap={16}
      >
        <View
          layout={{
            alignItems: "center",
            gap: 10,
            padding: 20,
            borderWidth: 1,
          }}
          style={{
            background: theme.groupedCard,
            borderColor: theme.borderSubtle,
            cornerRadius: 18,
          }}
        >
          <Icon name="checkmark.circle.fill" size={28} color={theme.online} />
          <Text fontSize={18} fontWeight="bold" color={theme.foreground}>
            {m(msg("Connected"))}
          </Text>
          <Text fontSize={14} lineHeight={20} color={theme.secondary} numberOfLines={0}>
            {m(msg("Your host is reachable again and threads are syncing."))}
          </Text>
        </View>
        <ActionButton
          icon="checkmark"
          label={m(msg("Done"))}
          primary
          onPress={() => dismissRecoverySheet(activeSession.session)}
        />
      </ScrollPage>
    );
  }

  const handleAction = (action: RecoveryAction) => {
    void runRecoveryAction(action, recovery, activeSession);
  };

  return (
    <ScrollPage
      background={theme.screen}
      paddingHorizontal={20}
      paddingTop={20}
      paddingBottom={20}
      gap={16}
    >
      <View layout={{ gap: 6 }}>
        <Text fontSize={20} fontWeight="bold" color={theme.foreground} numberOfLines={0}>
          {recovery.headline}
        </Text>
        <Text fontSize={14} lineHeight={20} color={theme.secondary} numberOfLines={0}>
          {recovery.summary}
        </Text>
      </View>

      <View
        layout={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          padding: 16,
          gap: 8,
          borderWidth: 1,
        }}
        style={{
          background: theme.groupedCard,
          borderColor: theme.borderSubtle,
          cornerRadius: 18,
        }}
      >
        {recovery.nodes.map((node, index) => {
          const color = nodeToneColor(theme, node.tone);
          return (
            <View
              key={node.id}
              layout={{ flex: 1, flexDirection: "row", alignItems: "center", gap: 6 }}
            >
              {index > 0 ? (
                <View
                  layout={{ width: 14, height: 1 }}
                  style={{ background: theme.borderSubtle }}
                />
              ) : null}
              <View layout={{ flex: 1, alignItems: "center", gap: 6 }}>
                <View
                  layout={{
                    width: 40,
                    height: 40,
                    alignItems: "center",
                    justifyContent: "center",
                    borderWidth: 1,
                  }}
                  style={{
                    background: theme.screen,
                    borderColor: color,
                    cornerRadius: 14,
                  }}
                >
                  <Icon name={node.icon} size={18} color={color} />
                </View>
                <Text
                  fontSize={12}
                  fontWeight="semibold"
                  color={theme.foreground}
                  numberOfLines={1}
                >
                  {node.label}
                </Text>
                <Text fontSize={11} color={color} numberOfLines={1}>
                  {node.status}
                </Text>
              </View>
            </View>
          );
        })}
      </View>

      <ActionButton
        icon={recovery.primaryAction.icon}
        label={recovery.primaryAction.label}
        primary
        onPress={() => handleAction(recovery.primaryAction)}
      />

      {recovery.secondaryActions.length > 0 ? (
        <View layout={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
          {recovery.secondaryActions.map((action) => (
            <View key={action.kind} layout={{ flexGrow: 1 }}>
              <ActionButton
                icon={action.icon}
                label={action.label}
                onPress={() => handleAction(action)}
              />
            </View>
          ))}
        </View>
      ) : null}

      {recovery.tip !== null ? (
        <View
          layout={{ padding: 14, gap: 6, borderWidth: 1 }}
          style={{
            background: theme.groupedCard,
            borderColor: theme.borderSubtle,
            cornerRadius: 14,
          }}
        >
          <Text fontSize={13} lineHeight={18} color={theme.secondary} numberOfLines={0}>
            {recovery.tip}
          </Text>
        </View>
      ) : null}

      {recovery.diagnosis !== null ? (
        <View layout={{ gap: 10 }}>
          <Pressable
            onPress={() => setShowDetails((current) => !current)}
            layout={{
              minHeight: 38,
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "space-between",
              paddingLeft: 4,
              paddingRight: 4,
            }}
          >
            <Text fontSize={13} fontWeight="semibold" color={theme.muted}>
              {showDetails ? m(msg("Hide technical details")) : m(msg("Technical details"))}
            </Text>
            <Icon
              name={showDetails ? "chevron.up" : "chevron.down"}
              size={12}
              color={theme.iconMuted}
            />
          </Pressable>

          {showDetails ? (
            <View
              layout={{ padding: 14, gap: 10, borderWidth: 1 }}
              style={{
                background: theme.groupedCard,
                borderColor: theme.borderSubtle,
                cornerRadius: 14,
              }}
            >
              <Text fontSize={12} lineHeight={18} color={theme.muted} numberOfLines={0}>
                {recovery.diagnosis.facts.map(([label, value]) => `${label}: ${value}`).join("\n")}
              </Text>
              <ActionButton
                icon="doc.on.doc"
                label={m(msg("Copy diagnostics"))}
                onPress={() =>
                  copyText(connectionDiagnosisText(recovery.hostLabel, recovery.diagnosis!))
                }
              />
              {recovery.diagnosis.moreInfoUrl !== null ? (
                <ActionButton
                  icon="safari"
                  label={m(msg("More info"))}
                  onPress={() => openUrl(recovery.diagnosis!.moreInfoUrl!)}
                />
              ) : null}
            </View>
          ) : null}
        </View>
      ) : null}
    </ScrollPage>
  );
}
