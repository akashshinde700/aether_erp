/** Serializable data contracts shared by the BOM pages (server) and the BOM editor (client). */

export type BomFormItem = {
  id: number;
  code: string;
  name: string;
  type: string;
  isActive: boolean;
  uomId: number | null;
  uom: string | null;
  altUomId: number | null;
  altUom: string | null;
  /** 1 stock unit = altFactor alternate units. */
  altFactor: number | null;
  /** Fallback unit rate per stock unit (sub-BOM cost → standard cost → purchase rate). */
  rate: number | null;
  rateSource: "SUB_BOM" | "STANDARD" | "PURCHASE" | null;
  preferredVendorId: number | null;
  partNo: string | null;
  size: string | null;
  /** The active BOM of the item in the editor's partition (the context project first, then standard). */
  activeBom: { id: number; code: string; projectId?: number | null } | null;
  /** Free stock (available to promise, net of open production); null when the viewer may not see stock. */
  free: number | null;
  onHand: number | null;
  reserved: number | null;
};

/** An open project a BOM can be engineered for (round 3: project BOMs). */
export type BomFormProject = { id: number; code: string; name: string; status: string };

export type BomFormOptions = {
  items: BomFormItem[];
  vendors: { id: number; name: string; code: string; type: string }[];
  uoms: { id: number; code: string; name: string }[];
  stockVisible: boolean;
  /** Projects the viewer may attach a project BOM to (empty without pm read access). */
  projects: BomFormProject[];
  /** Company.requireBomApproval: new BOMs start as drafts and approval makes them active. */
  approvalRequired: boolean;
};

export type BomFormLine = {
  id?: number;
  itemId: number;
  size: string;
  uomId: number | null;
  qty: number;
  scrapPct: number;
  make: string;
  vendorId: number | null;
  rate: number | null;
  remarks: string;
};

export type BomFormInitial = {
  code: string;
  name: string;
  finishedItemId: number | null;
  bomType: "MANUFACTURE" | "KIT";
  isActive: boolean;
  notes: string;
  revision?: number;
  lines: BomFormLine[];
  /** Project of a PROJECT BOM (null / undefined = standard BOM). */
  projectId?: number | null;
  /** Lifecycle status of the BOM being edited (create: undefined). */
  status?: string;
  /** Code of the BOM this one revises, when it is a revision draft. */
  supersedesCode?: string | null;
};

export const ITEM_TYPE_LABEL: Record<string, string> = {
  RAW_MATERIAL: "Raw material",
  SEMI_FINISHED: "Semi-finished",
  FINISHED: "Finished good",
  CONSUMABLE: "Consumable",
  SERVICE: "Service",
};

/**
 * What the viewer may do with a BOM right now (server: bomPermissions in src/server/api/boms.ts; the
 * detail page passes it to BomActions). The handlers enforce the same rules.
 */
export type BomActionPerms = {
  canWrite: boolean;
  canEdit: boolean;
  canSubmit: boolean;
  canApprove: boolean;
  canReject: boolean;
  canWithdraw: boolean;
  canRevise: boolean;
  canActivate: boolean;
  /** Why the BOM can't be edited in place (under review / approved under requireBomApproval). */
  readOnlyReason: string | null;
};
