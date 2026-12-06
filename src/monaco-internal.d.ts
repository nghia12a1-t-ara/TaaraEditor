// Monaco internals with no published types. Only the parts Taara uses.
declare module "monaco-editor/esm/vs/platform/actions/common/actions.js" {
  export class MenuId {
    static readonly EditorContext: MenuId;
    constructor(id: string);
  }
  export const MenuRegistry: {
    appendMenuItem(
      menu: MenuId,
      item:
        | { command: { id: string; title: string }; group?: string; order?: number }
        | { submenu: MenuId; title: string; group?: string; order?: number },
    ): { dispose(): void };
  };
}
