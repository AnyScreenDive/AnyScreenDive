import "./i18n/index.ts";

export { App, App as WorkbenchApp, type WorkbenchAppProps } from "./App.tsx";
export {
  WorkbenchExtensionProvider,
  useWorkbenchExtension,
} from "./extensions/context.tsx";
export {
  localizeSchemaFieldLabel,
  localizeSchemaOptionLabel,
  normalizeStarterPromptItems,
  orderHomeSectionIds,
  toRunCardActionDTO,
  type DeviceDetailSlotContext,
  type DeviceDetailSlotContributor,
  type DeviceDetailTabContributor,
  type HomeSectionContext,
  type RunCardActionDTO,
  type SettingsSectionContributor,
  type SkillTabContributor,
  type StarterPromptContext,
  type StarterPromptItem,
  type TranslateFn,
  type WorkbenchAuthContext,
  type WorkbenchBrandConfig,
  type WorkbenchContext,
  type WorkbenchExtensionPack,
} from "./extensions/types.ts";
export {
  ApiError,
  ControlEventSubscriber,
  coreApi,
  normalizeDeviceList,
  type AuthStatusDTO,
  type TlsTier,
} from "./store/apiClient.ts";
export {
  setCustomControlEventHandler,
  useWorkbenchStore,
  type CustomControlEventHandler,
  type CustomControlEventPayload,
  type ThemePreference,
  type WorkbenchStoreState,
} from "./store/workbenchStore.ts";
export * from "./store/types.ts";
export * from "./components/ui/MacPrimitives.tsx";
export * from "./components/OrbLogo.tsx";
export { ProfileAvatarBadge } from "./components/ProfileAvatarBadge.tsx";
export {
  PluginProfileManagerModal,
  type PluginProfileManagerModalProps,
} from "./components/PluginProfileManagerModal.tsx";
export * from "./components/PluginProfileSection.tsx";
export * from "./components/useDeviceLiveView.ts";
export {
  INITIAL_MEDIA_TELEMETRY,
  LiveViewportCanvas,
  VisualCueOverlay,
  useFittedFrameBox,
  type LiveViewportCanvasProps,
  type LiveViewportHandle,
} from "./components/LiveViewportCanvas.tsx";
