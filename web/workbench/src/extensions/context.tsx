import { createContext, useContext, type ReactNode } from "react";
import type { WorkbenchExtensionPack } from "./types.ts";

const WorkbenchExtensionContext = createContext<WorkbenchExtensionPack | undefined>(undefined);

export function WorkbenchExtensionProvider({
  extension,
  children,
}: {
  readonly extension?: WorkbenchExtensionPack;
  readonly children: ReactNode;
}) {
  return (
    <WorkbenchExtensionContext.Provider value={extension}>
      {children}
    </WorkbenchExtensionContext.Provider>
  );
}

export function useWorkbenchExtension(): WorkbenchExtensionPack | undefined {
  return useContext(WorkbenchExtensionContext);
}
