import { useCallback, useEffect, useRef, useState } from "react";
import { useWorkbenchStore } from "../store/workbenchStore.ts";
import { readInitialSessionIdFromHash, updateHashSessionId } from "./DeviceDetailPaneLayout.tsx";
import type { SessionDrawerItem } from "./SessionDrawerPopover.tsx";
import { pickInitialDeviceSessionId } from "./sessionHelpers.ts";

export { pickInitialDeviceSessionId };

export interface UseDeviceSessionsOptions {
  readonly pluginId: string;
  readonly deviceId: string;
  readonly initialSessionId?: string;
  readonly onFocusAiTab: () => void;
}

export function useDeviceSessions({
  pluginId,
  deviceId,
  initialSessionId,
  onFocusAiTab,
}: UseDeviceSessionsOptions) {
  const [activeSessionId, setActiveSessionId] = useState<string | null>(
    () => initialSessionId?.trim() || readInitialSessionIdFromHash(),
  );
  const [deviceSessions, setDeviceSessions] = useState<SessionDrawerItem[]>([]);
  const [skillInsertToken, setSkillInsertToken] = useState<{ readonly id: number; readonly text: string } | null>(null);
  const skillSeqRef = useRef(0);
  const userRequestedNewSessionRef = useRef(false);
  const initialSessionCheckedRef = useRef(false);
  const prevTargetKeyRef = useRef(`${pluginId}\0${deviceId}`);

  useEffect(() => {
    const nextKey = `${pluginId}\0${deviceId}`;
    if (prevTargetKeyRef.current === nextKey) return;
    prevTargetKeyRef.current = nextKey;
    initialSessionCheckedRef.current = false;
    userRequestedNewSessionRef.current = false;
    setActiveSessionId(initialSessionId?.trim() || readInitialSessionIdFromHash());
  }, [pluginId, deviceId, initialSessionId]);

  const pendingSkillInsert = useWorkbenchStore((s) => s.pendingSkillInsert);
  const clearPendingSkillInsert = useWorkbenchStore((s) => s.clearPendingSkillInsert);
  useEffect(() => {
    if (!pendingSkillInsert) return;
    skillSeqRef.current += 1;
    onFocusAiTab();
    setSkillInsertToken({ id: skillSeqRef.current, text: pendingSkillInsert.text });
    clearPendingSkillInsert();
  }, [pendingSkillInsert, clearPendingSkillInsert, onFocusAiTab]);

  const refreshDeviceSessions = useCallback(async () => {
    try {
      const qs = new URLSearchParams({ pluginId, deviceId, limit: "100" });
      const res = await fetch(`/api/v1/sessions?${qs.toString()}`, { credentials: "same-origin" });
      if (!res.ok) return;
      const data = (await res.json()) as { sessions?: SessionDrawerItem[] };
      const list = Array.isArray(data.sessions) ? data.sessions : [];
      setDeviceSessions(list);
      if (!initialSessionCheckedRef.current) {
        initialSessionCheckedRef.current = true;
        if (!initialSessionId && !readInitialSessionIdFromHash() && !userRequestedNewSessionRef.current && list.length > 0) {
          const pickedId = pickInitialDeviceSessionId(list);
          if (pickedId) {
            setActiveSessionId((prev) => {
              if (prev !== null || userRequestedNewSessionRef.current) return prev;
              updateHashSessionId(pluginId, deviceId, pickedId);
              return pickedId;
            });
          }
        }
      }
    } catch {
      /* ignore transient fetch errors */
    }
  }, [pluginId, deviceId, initialSessionId]);

  useEffect(() => {
    void refreshDeviceSessions();
  }, [refreshDeviceSessions]);

  const handleSessionChange = useCallback(
    (nextSessionId: string | null) => {
      if (nextSessionId) {
        userRequestedNewSessionRef.current = false;
        setActiveSessionId(nextSessionId);
        updateHashSessionId(pluginId, deviceId, nextSessionId);
        void refreshDeviceSessions();
      } else {
        userRequestedNewSessionRef.current = true;
        setActiveSessionId(null);
        updateHashSessionId(pluginId, deviceId, null);
      }
    },
    [pluginId, deviceId, refreshDeviceSessions],
  );

  const handleSwitchSession = useCallback(
    (nextSessionId: string) => {
      userRequestedNewSessionRef.current = false;
      onFocusAiTab();
      if (nextSessionId === activeSessionId) return;
      setActiveSessionId(nextSessionId);
      updateHashSessionId(pluginId, deviceId, nextSessionId);
    },
    [activeSessionId, pluginId, deviceId, onFocusAiTab],
  );

  const handleNewSession = useCallback(() => {
    userRequestedNewSessionRef.current = true;
    onFocusAiTab();
    setActiveSessionId(null);
    updateHashSessionId(pluginId, deviceId, null);
  }, [pluginId, deviceId, onFocusAiTab]);

  const handleInsertSkill = useCallback(
    (skillName: string) => {
      onFocusAiTab();
      skillSeqRef.current += 1;
      setSkillInsertToken({ id: skillSeqRef.current, text: `/skill:${skillName} ` });
    },
    [onFocusAiTab],
  );

  return {
    activeSessionId,
    deviceSessions,
    skillInsertToken,
    handleSessionChange,
    handleSwitchSession,
    handleNewSession,
    handleInsertSkill,
  };
}
