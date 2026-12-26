/**
 * Single navigation source: the sidebar, the command palette, breadcrumbs and the
 * "+ New" quick-create menu all read this file.
 *
 * Every link's `area` is the permission-matrix module the page itself checks with
 * requirePageAccess() (see PAGE_MODULES in ./permissions), so a role only sees links it
 * can open. `newHref` is the create form for that page; it is offered when the role has
 * write access to the form's module (jobcard creation has its own rule).
 *
 * Isomorphic: no "use client", no browser APIs (layout.tsx parses the prefs cookie here).
 */
import type { LucideIcon } from "lucide-react";
import {
  Activity, ArrowLeftRight, Award, BadgeIndianRupee, Banknote, BarChart2, BarChart3, Barcode, Bell, BookLock, BookOpen, Boxes,
  Briefcase, Building, Building2, Calculator, CalendarClock, CalendarCog, CalendarDays, CalendarRange, ChartGantt, ChartLine,
  ClipboardCheck, ClipboardList, ClipboardPen, ClockAlert, Cog, Coins, Contact, Container, CreditCard, Diff, Factory,
  FileChartColumn, FileCheck, FileCheck2, FileClock, FileDiff, FileMinus, FileSpreadsheet, FileText, FileWarning, FolderKanban,
  Forklift, Gauge, GitBranch, GitCompareArrows, HandCoins, Hammer, Handshake, HardHat, Hash, Headset, History, Hourglass, Inbox,
  IndianRupee, Landmark, Layers, LayoutDashboard, Lightbulb, ListChecks, ListRestart, ListTodo, ListTree, LockKeyhole,
  MessagesSquare, Network, NotebookPen, PackageCheck, PackageOpen, PackagePlus, PackageSearch, PackageX, Percent, Receipt,
  ReceiptIndianRupee, ReceiptText, RotateCcw, Route, Ruler, Scale, ScanBarcode, ScanSearch, Send, Settings, Sheet, ShieldAlert,
  ShieldCheck, ShieldPlus, ShoppingCart, Siren, SlidersHorizontal, SquareKanban, Tags, Target, Timer, TimerOff, ToggleRight,
  TrendingUp, Truck, Undo2, UserCheck, Users, Wallet, Warehouse, Waypoints, Workflow, Wrench,
} from "lucide-react";
import { can, canCreateJobcard, moduleForPath } from "./permissions";

export type NavLink = {
  /** May carry a query string, e.g. /parties?type=CUSTOMER. Unique across the whole nav. */
  href: string;
  label: string;
  icon: LucideIcon;
  /**
   * Permission-matrix module the page checks; read access shows the link. A module the
   * matrix does not know yet is hidden for every role (can() fails closed).
   */
  area: string;
  /** Aliases for the sidebar filter and the command palette ("DC", "indent", "GRN", …). */
  keywords?: string[];
  /** Create form for this page, offered in "+ New" and the command palette. */
  newHref?: string;
  newLabel?: string;
  /** Sub-heading inside a large group (Manufacturing › Planning, …); consecutive links share it. */
  section?: string;
};

export type NavGroup = {
  id: string;
  label: string;
  icon: LucideIcon;
  items: NavLink[];
  /** Rendered without a collapsible header (always visible). */
  flat?: boolean;
  /** Expanded when the user has not chosen otherwise. */
  defaultOpen?: boolean;
  /** The group's dashboard page (breadcrumb target for the group name). */
  dashboardHref?: string;
};

export const NAV_GROUPS: NavGroup[] = [
  {
    id: "home", label: "Home", icon: LayoutDashboard, flat: true,
    items: [
      { href: "/home", label: "Dashboard", icon: LayoutDashboard, area: "dashboard", keywords: ["home", "overview", "kpi", "erp dashboard"] },
      // Round 3 · C9: everything that needs attention today, most urgent first (sections follow module read access).
      { href: "/action-center", label: "Action Centre", icon: Siren, area: "dashboard", keywords: ["action center", "action centre", "needs attention", "to do today", "priorities", "overdue", "critical", "follow up"] },
      // Round 6: every report the role may open, grouped as in the sidebar.
      { href: "/reports", label: "Report Centre", icon: FileChartColumn, area: "reports", keywords: ["report center", "report centre", "reports", "all reports", "mis", "registers"] },
    ],
  },
  {
    id: "work", label: "Work", icon: HardHat, defaultOpen: true,
    items: [
      { href: "/my-work", label: "My Work", icon: HardHat, area: "my-work", keywords: ["assignments", "my tasks", "todo", "operator", "drawings"] },
      { href: "/my-projects", label: "My Projects", icon: Send, area: "my-projects", keywords: ["project engineer", "pe", "assigned projects"] },
      { href: "/department", label: "Department", icon: Building2, area: "department", keywords: ["department head", "dh", "delegation", "team work"] },
      { href: "/approvals", label: "Approvals", icon: ClipboardCheck, area: "approvals", keywords: ["approve", "pending approval", "authorise", "authorize"] },
      { href: "/notifications", label: "Notifications", icon: Bell, area: "notifications", keywords: ["alerts", "bell", "messages", "reminders"] },
      { href: "/vendor-portal", label: "Vendor Portal", icon: PackageCheck, area: "vendor-portal", keywords: ["vendor", "portal", "supplier login"] },
    ],
  },
  {
    id: "crm", dashboardHref: "/crm", label: "CRM", icon: Target,
    items: [
      { href: "/crm", label: "CRM dashboard", icon: Gauge, area: "crm", keywords: ["crm", "pipeline", "funnel", "sales funnel"] },
      { href: "/crm/leads", label: "Leads", icon: Target, area: "crm", keywords: ["lead", "enquiry", "enquiries", "inquiry", "prospect", "indiamart"], newHref: "/crm/leads/new", newLabel: "New lead" },
      { href: "/crm/deals", label: "Deals", icon: Handshake, area: "crm", keywords: ["deal", "opportunity", "pipeline", "kanban", "won", "lost"], newHref: "/crm/deals/new", newLabel: "New deal" },
      { href: "/crm/contacts", label: "Contacts", icon: Contact, area: "crm", keywords: ["contact", "person", "people", "phone book"] },
      { href: "/crm/tasks", label: "Tasks", icon: ListTodo, area: "crm", keywords: ["task", "follow up", "follow-up", "todo", "reminder", "call", "meeting"] },
    ],
  },
  {
    id: "sales", dashboardHref: "/sales", label: "Sales", icon: ReceiptText,
    items: [
      { href: "/sales", label: "Sales dashboard", icon: Gauge, area: "invoices", keywords: ["sales dashboard", "revenue", "selling"] },
      { href: "/parties?type=CUSTOMER", label: "Customers", icon: Users, area: "parties", keywords: ["customer", "client", "buyer", "party", "debtor", "parties"], newHref: "/parties/new", newLabel: "New party" },
      { href: "/quotations", label: "Quotations", icon: FileText, area: "quotations", keywords: ["quote", "quotation", "estimate", "qtn", "proposal", "offer"], newHref: "/quotations/new", newLabel: "New quotation" },
      { href: "/sales-orders", label: "Sales Orders", icon: ClipboardList, area: "sales-orders", keywords: ["so", "order", "customer order", "booking"], newHref: "/sales-orders/new", newLabel: "New sales order" },
      { href: "/proforma-invoices", label: "Proforma Invoices", icon: FileClock, area: "proforma-invoices", keywords: ["proforma", "pro forma", "pro-forma", "pi", "advance invoice", "pi number"], newHref: "/proforma-invoices/new", newLabel: "New proforma invoice" },
      { href: "/invoices", label: "Invoices", icon: ReceiptText, area: "invoices", keywords: ["invoice", "bill", "tax invoice", "inv", "e-invoice", "billing", "sale"], newHref: "/invoices/new", newLabel: "New invoice" },
      { href: "/dispatch", label: "Dispatch Challans", icon: Truck, area: "dispatch", keywords: ["dispatch", "dc", "challan", "delivery", "shipment"], newHref: "/dispatch/new", newLabel: "New dispatch challan" },
      { href: "/delivery-challans", label: "Delivery Challans", icon: Container, area: "delivery-challans", keywords: ["delivery challan", "dlc", "returnable", "non-returnable", "rule 55", "job work challan", "challan", "sample"], newHref: "/delivery-challans/new", newLabel: "New delivery challan" },
      { href: "/eway-bills", label: "E-way Bills", icon: Route, area: "eway-bills", keywords: ["ewb", "eway", "e-way", "e way bill", "eway bill", "transport", "vehicle", "part b"], newHref: "/eway-bills/new", newLabel: "New e-way bill" },
      { href: "/sales-returns", label: "Sales Returns", icon: Undo2, area: "sales-returns", keywords: ["return", "sr", "customer return", "rejection"], newHref: "/sales-returns/new", newLabel: "New sales return" },
      { href: "/credit-notes", label: "Credit & Debit Notes", icon: FileDiff, area: "credit-notes", keywords: ["credit note", "debit note", "cn", "dn", "note"] },
      { href: "/back-orders", label: "Back Orders", icon: ListRestart, area: "back-orders", keywords: ["backorder", "pending order", "short supply", "balance qty"] },

      { section: "Reports", href: "/reports/dispatch-unbilled", label: "Dispatched, Not Billed", icon: ReceiptIndianRupee, area: "reports", keywords: ["unbilled dispatch", "dispatch not invoiced", "to invoice", "billing pending", "uninvoiced", "dc not billed"] },
      { section: "Reports", href: "/reports/sales-register", label: "Sales Register", icon: FileSpreadsheet, area: "reports", keywords: ["sales register", "sales book", "invoice register", "customer wise sales", "item wise sales", "hsn wise sales", "monthly sales", "salesperson sales"] },
    ],
  },
  {
    id: "purchase", dashboardHref: "/purchase", label: "Purchase", icon: ShoppingCart,
    items: [
      { href: "/purchase", label: "Purchase dashboard", icon: Gauge, area: "purchase-orders", keywords: ["purchase dashboard", "procurement", "buying"] },
      { href: "/parties?type=SUPPLIER", label: "Suppliers", icon: Briefcase, area: "parties", keywords: ["supplier", "vendor", "creditor", "party", "parties"], newHref: "/parties/new", newLabel: "New party" },
      { href: "/requisitions", label: "Requisitions", icon: ClipboardPen, area: "requisitions", keywords: ["indent", "requisition", "pr", "purchase request", "material request", "req"], newHref: "/requisitions/new", newLabel: "New requisition" },
      { href: "/rfqs", label: "RFQs & Quote Comparison", icon: MessagesSquare, area: "rfqs", keywords: ["rfq", "request for quotation", "enquiry to supplier", "quotation comparison", "quote comparison", "comparative statement", "supplier quote", "vendor quote", "l1", "tender"], newHref: "/rfqs/new", newLabel: "New RFQ" },
      { href: "/rfqs/quotes", label: "Supplier Quotes", icon: GitCompareArrows, area: "rfqs", keywords: ["supplier quotes", "sq", "quotation received", "vendor offer"] },
      { href: "/vendor-prices", label: "Vendor Price List", icon: Tags, area: "rfqs", keywords: ["price list", "vendor price", "supplier rate", "rate contract", "last purchase price", "l1"] },
      { href: "/purchase-orders", label: "Purchase Orders", icon: ShoppingCart, area: "purchase-orders", keywords: ["po", "purchase order", "order to supplier"], newHref: "/purchase-orders/new", newLabel: "New purchase order" },
      { href: "/purchase/pending-receipts", label: "Pending Receipts", icon: Inbox, area: "purchase-orders", keywords: ["pending receipt", "open po", "po balance", "to receive", "expected delivery", "overdue delivery", "due from supplier"] },
      { href: "/purchase-suggestions", label: "Purchase Suggestions", icon: Lightbulb, area: "purchase-orders", keywords: ["reorder", "shortage", "min stock", "suggestion", "auto po"] },
      { href: "/grn", label: "Goods Receipts", icon: PackageCheck, area: "grn", keywords: ["grn", "goods receipt", "inward", "receive", "mrn", "receipt note"], newHref: "/grn/new", newLabel: "New GRN" },
      // Labels avoid "GRN" so a search for "grn" still lands on Goods Receipts first (the keywords carry it).
      { href: "/grn/pending-qc", label: "Pending Inward QC", icon: ShieldAlert, area: "grn", keywords: ["grn qc", "incoming inspection", "inward inspection", "pending qc", "iqc", "quality hold"] },
      { href: "/grn/rejections", label: "Inward Rejections", icon: PackageX, area: "grn", keywords: ["grn rejection", "rejected material", "rejected qty", "inward rejection", "supplier rejection"] },
      { href: "/vendor-bills", label: "Vendor Bills", icon: FileMinus, area: "vendor-bills", keywords: ["bill", "purchase invoice", "supplier invoice", "vb", "payable"], newHref: "/vendor-bills/new", newLabel: "New vendor bill" },
      { href: "/purchase-returns", label: "Purchase Returns", icon: RotateCcw, area: "purchase-returns", keywords: ["return to vendor", "debit", "rejection", "rtv"], newHref: "/purchase-returns/new", newLabel: "New purchase return" },

      { section: "Reports", href: "/reports/three-way-match", label: "Three-way Match", icon: FileCheck, area: "reports", keywords: ["3-way match", "three way match", "po grn bill", "bill matching", "price variance", "qty variance", "unbilled grn"] },
      { section: "Reports", href: "/reports/supplier-performance", label: "Supplier Performance", icon: Award, area: "reports", keywords: ["vendor scorecard", "supplier rating", "supplier ranking", "vendor ranking", "on-time delivery", "rejection rate"] },
      { section: "Reports", href: "/reports/purchase-register", label: "Purchase Register", icon: Receipt, area: "reports", keywords: ["purchase register", "purchase book", "bill register", "vendor wise purchase", "hsn wise purchase", "rcm", "reverse charge"] },
    ],
  },
  {
    id: "inventory", dashboardHref: "/inventory", label: "Inventory", icon: Boxes,
    items: [
      { href: "/inventory", label: "Inventory dashboard", icon: Gauge, area: "stock", keywords: ["inventory dashboard", "stock overview", "store dashboard"] },
      { href: "/items", label: "Items", icon: Boxes, area: "items", keywords: ["item", "product", "material", "sku", "part", "raw material", "hsn", "finished goods"], newHref: "/items/new", newLabel: "New item" },
      // Round 6: item masters (pages under /settings, item-master access)
      { href: "/settings/uoms", label: "Units of Measure", icon: Ruler, area: "items", keywords: ["uom", "unit", "units of measure", "pcs", "kg", "nos", "unit master"] },
      { href: "/settings/item-categories", label: "Item Categories", icon: ListTree, area: "items", keywords: ["category", "item group", "sub category", "category tree", "item category", "group master"] },
      { href: "/stock", label: "Stock Ledger", icon: Layers, area: "stock", keywords: ["stock", "balance", "on hand", "ledger", "quantity", "closing stock"] },
      { href: "/stock/availability", label: "Stock Availability (ATP)", icon: ScanSearch, area: "stock", keywords: ["atp", "available to promise", "free stock", "availability", "reserved stock", "net stock"] },
      { href: "/stock-entries", label: "Stock Entries", icon: ArrowLeftRight, area: "stock-entries", keywords: ["adjustment", "transfer", "stock entry", "se", "opening stock"], newHref: "/stock-entries/new", newLabel: "New stock entry" },
      { href: "/stock-transfers", label: "Stock Transfers", icon: Forklift, area: "stock-transfers", keywords: ["stock transfer", "inter-warehouse", "move stock", "store to store", "warehouse transfer", "st", "qc hold release"], newHref: "/stock-transfers/new", newLabel: "New stock transfer" },
      { href: "/stock-reservations", label: "Stock Reservations", icon: LockKeyhole, area: "stock-reservations", keywords: ["reservation", "reserve stock", "hold stock", "allocated stock", "earmark", "soft allocation"], newHref: "/stock-reservations/new", newLabel: "New stock reservation" },
      { href: "/material-requirements", label: "Material Requirements", icon: PackagePlus, area: "material-requirements", keywords: ["mr", "material requirement", "material required", "bom demand", "work order material", "shortage", "shortage indent", "kitting"], newHref: "/material-requirements/new", newLabel: "New material requirement" },
      { href: "/lots", label: "Lots & Serials", icon: ScanBarcode, area: "lots", keywords: ["lot", "batch", "batch number", "lot number", "serial", "serial number", "heat number", "expiry"] },
      { href: "/lots/trace", label: "Traceability", icon: Waypoints, area: "lots", keywords: ["trace", "traceability", "genealogy", "lot trace", "serial trace", "batch trace", "recall", "forward trace", "backward trace"] },
      { href: "/lots/serials", label: "Serial Numbers", icon: Barcode, area: "lots", keywords: ["serial register", "serial numbers", "warranty serial"] },
      { href: "/lots/allocate", label: "Lot Allocation", icon: ListTree, area: "lots", keywords: ["allocate lot", "fefo", "batch pick"] },
      { href: "/lots/reconciliation", label: "Lot Reconciliation", icon: Scale, area: "lots", keywords: ["lot reconciliation", "batch vs stock"] },
      { href: "/lots/settings", label: "Lot Tracking Settings", icon: SlidersHorizontal, area: "lots", keywords: ["lot tracked", "serial tracked", "shelf life"] },
      { href: "/issue-slips", label: "Issue Slips (Bays)", icon: PackageOpen, area: "issue-slips", keywords: ["issue", "material issue", "bay", "is", "issue slip"], newHref: "/issue-slips/new", newLabel: "New issue slip" },
      { href: "/warehouses", label: "Warehouses", icon: Warehouse, area: "warehouses", keywords: ["warehouse", "store", "godown", "location"], newHref: "/warehouses/new", newLabel: "New warehouse" },
      { href: "/customer-material", label: "Customer Material", icon: PackageOpen, area: "customer-material", keywords: ["customer material", "free issue", "job work material", "cm"], newHref: "/customer-material/new", newLabel: "New customer material entry" },
      { href: "/hsn-approvals", label: "HSN Approvals", icon: ListChecks, area: "hsn-approvals", keywords: ["hsn", "sac", "tax code", "hsn code"] },

      { section: "Reports", href: "/reports/stock-statement", label: "Stock Statement", icon: FileChartColumn, area: "reports", keywords: ["stock statement", "opening closing", "stock summary", "inward outward", "movement summary", "stock register"] },
      { section: "Reports", href: "/reports/inventory-planning", label: "Inventory Planning", icon: CalendarRange, area: "reports", keywords: ["slow moving", "dead stock", "non-moving", "reorder level", "overstock", "stock buckets", "safety stock"] },
      { section: "Reports", href: "/reports/consumption", label: "Store Consumption", icon: PackageX, area: "reports", keywords: ["consumption", "department consumption", "store issue", "consumables", "stores expense", "department wise issue"] },
    ],
  },
  {
    id: "bom", label: "Bill of Material", icon: GitBranch,
    items: [
      { href: "/boms", label: "BOMs", icon: GitBranch, area: "boms", keywords: ["bom", "bill of material", "bill of materials", "recipe", "structure", "components", "where used", "kit"], newHref: "/boms/new", newLabel: "New BOM" },
    ],
  },
  {
    id: "manufacturing", dashboardHref: "/manufacturing", label: "Manufacturing", icon: Factory,
    items: [
      { href: "/manufacturing", label: "Manufacturing dashboard", icon: Gauge, area: "analytics-production", keywords: ["production dashboard", "shop floor", "manufacturing dashboard"] },
      { href: "/jobcards", label: "Jobcards", icon: Wrench, area: "jobcards", keywords: ["jobcard", "job card", "jc", "work order", "drawing", "assembly"], newHref: "/jobcards/new", newLabel: "New jobcard" },
      { href: "/projects", label: "Project Register", icon: FolderKanban, area: "projects", keywords: ["project", "projects", "prj", "project number", "project status", "jobcard projects"] },
      { href: "/production", label: "Production Batches", icon: Factory, area: "production", keywords: ["production", "batch", "pb", "output", "production entry"], newHref: "/production/new", newLabel: "New production batch" },
      { href: "/scheduling", label: "Scheduling", icon: CalendarClock, area: "scheduling", keywords: ["schedule", "planning", "gantt", "calendar", "board"] },

      { section: "Planning", href: "/mrp", label: "MRP Runs", icon: PackageSearch, area: "mrp", keywords: ["mrp", "material requirement planning", "material planning", "planning", "shortage", "net requirement", "planned order"], newHref: "/mrp/new", newLabel: "New MRP run" },
      { section: "Planning", href: "/mrp/forecasts", label: "Demand Forecasts", icon: ChartLine, area: "mrp", keywords: ["forecast", "demand forecast", "demand plan", "sales forecast"] },
      { section: "Planning", href: "/routings", label: "Routings", icon: Network, area: "routing", keywords: ["routing", "route card", "operation sequence", "process sheet", "operations", "cycle time"] },
      { section: "Planning", href: "/work-centers", label: "Work Centers", icon: Building, area: "routing", keywords: ["work center", "work centre", "workstation", "cell", "line", "machine group"] },
      { section: "Planning", href: "/processes", label: "Processes", icon: Workflow, area: "processes", keywords: ["process", "operation", "stage", "process master"], newHref: "/processes/new", newLabel: "New process" },
      { section: "Planning", href: "/capacity", label: "Capacity Planning", icon: ChartGantt, area: "routing", keywords: ["capacity", "load", "crp", "capacity planning", "work center load", "utilisation", "utilization", "bottleneck"] },
      { section: "Planning", href: "/scheduling/planner", label: "Production Planner", icon: CalendarCog, area: "production-planning", keywords: ["finite capacity", "finite scheduler", "planner", "machine schedule", "machine load", "aps", "commit schedule", "double booking"] },
      { section: "Planning", href: "/routings/apply", label: "Apply Routing", icon: Route, area: "routing", keywords: ["apply routing", "plan operations", "route jobcard"] },

      { section: "Shop floor", href: "/machines", label: "Machines", icon: Cog, area: "machines", keywords: ["machine", "equipment", "cnc", "vmc", "lathe"], newHref: "/machines/new", newLabel: "New machine" },
      { section: "Shop floor", href: "/shifts", label: "Shifts & Holidays", icon: CalendarDays, area: "oee", keywords: ["shift", "holiday", "work calendar", "working hours", "calendar", "week off"] },
      { section: "Shop floor", href: "/downtime", label: "Machine Downtime", icon: TimerOff, area: "downtime", keywords: ["downtime", "breakdown", "stoppage", "idle", "machine down", "maintenance", "loss"], newHref: "/downtime/new", newLabel: "Log machine downtime" },
      { section: "Shop floor", href: "/downtime/logs", label: "Production Logs", icon: ClipboardList, area: "downtime", keywords: ["production log", "shift log", "machine log", "shift output", "rejects"], newHref: "/downtime/logs/new", newLabel: "Log shift production" },
      { section: "Shop floor", href: "/oee", label: "OEE", icon: Activity, area: "oee", keywords: ["oee", "overall equipment effectiveness", "availability", "performance", "quality rate", "efficiency", "breakdown"] },

      { section: "Quality", href: "/quality", label: "Quality Checks", icon: ShieldCheck, area: "quality", keywords: ["qc", "quality", "inspection", "test", "qc check"], newHref: "/quality/new", newLabel: "New quality check" },
      { section: "Quality", href: "/quality-templates", label: "Quality Templates", icon: FileCheck2, area: "quality-templates", keywords: ["qc template", "inspection template", "inspection plan", "inspection", "checklist", "quality parameters", "control plan"], newHref: "/quality-templates/new", newLabel: "New quality template" },
      { section: "Quality", href: "/quality-templates/ncr", label: "NCRs", icon: FileWarning, area: "quality", keywords: ["ncr", "non-conformance", "nonconformity", "capa", "corrective action", "disposition"] },
      { section: "Quality", href: "/quality-templates/aql", label: "AQL Tables", icon: Ruler, area: "quality-templates", keywords: ["aql", "sampling plan", "code letter", "acceptance number"] },
      { section: "Quality", href: "/vendor-rejections", label: "Vendor Rejections", icon: RotateCcw, area: "vendor-rejections", keywords: ["rejection", "vrej", "vendor reject", "ncr"] },

      { section: "Subcontracting", href: "/jobwork", label: "Jobwork", icon: Hammer, area: "jobwork", keywords: ["jobwork", "job work", "outsourcing", "jw", "subcontract"], newHref: "/jobwork/new", newLabel: "New jobwork challan" },
      { section: "Subcontracting", href: "/jobwork-transactions", label: "Inward / Outward", icon: ArrowLeftRight, area: "jobwork-transactions", keywords: ["inward", "outward", "jobwork transaction", "customer material in", "bill to ship to"], newHref: "/jobwork-transactions/new", newLabel: "New inward / outward" },
      { section: "Subcontracting", href: "/vendor-work-orders", label: "Vendor Work Orders", icon: ClipboardList, area: "vendor-work-orders", keywords: ["vwo", "subcontract", "vendor job", "outsourced operation"], newHref: "/vendor-work-orders/new", newLabel: "New vendor work order" },

      { section: "Reports", href: "/reports/bom-variance", label: "BOM Variance", icon: Diff, area: "reports", keywords: ["consumption variance", "material variance", "standard vs actual", "usage variance", "yield", "over consumption"] },
    ],
  },
  {
    id: "projects", dashboardHref: "/pm", label: "Projects", icon: SquareKanban,
    items: [
      { href: "/pm", label: "Project dashboard", icon: Gauge, area: "pm", keywords: ["project dashboard", "pm", "portfolio", "project status", "project management"] },
      { href: "/pm/projects", label: "Projects", icon: SquareKanban, area: "pm", keywords: ["project", "phase", "phases", "milestone", "wbs", "project plan", "budget"], newHref: "/pm/projects/new", newLabel: "New project" },
      { href: "/pm/tasks", label: "Project Tasks", icon: ListChecks, area: "pm", keywords: ["project task", "task", "phase", "milestone", "gantt", "kanban", "assignment"] },
      { href: "/pm/timesheets", label: "Timesheets", icon: Timer, area: "timesheets", keywords: ["timesheet", "time sheet", "hours", "time entry", "log time", "effort", "man hours"] },
      { href: "/project-costing", label: "Project Costing", icon: Coins, area: "project-costing", keywords: ["project cost", "cost sheet", "budget vs actual", "project margin", "job costing", "profitability"] },
    ],
  },
  {
    id: "service", label: "Service", icon: Headset,
    items: [
      { href: "/service-calls", label: "Service Calls", icon: Headset, area: "service-calls", keywords: ["service", "service call", "complaint", "ticket", "breakdown call", "field service", "site visit", "support"], newHref: "/service-calls/new", newLabel: "New service call" },
      { href: "/service-calls/contracts", label: "AMC / Warranty Contracts", icon: ShieldPlus, area: "service-calls", keywords: ["amc", "annual maintenance contract", "warranty", "guarantee", "service contract", "contract", "cmc"] },
    ],
  },
  {
    id: "accounting", dashboardHref: "/accounting", label: "Accounting", icon: BookOpen,
    items: [
      { href: "/accounting", label: "Accounts dashboard", icon: Gauge, area: "reports", keywords: ["accounts dashboard", "finance", "cash", "bank", "receivable", "payable"] },
      { href: "/accounts", label: "Chart of Accounts", icon: BookOpen, area: "accounts", keywords: ["ledger", "account", "coa", "chart", "account head"] },
      { href: "/settings/bank-accounts", label: "Bank & Cash Accounts", icon: Landmark, area: "accounts", keywords: ["bank account", "bank ledger", "cash ledger", "cash in hand", "overdraft", "opening balance", "ifsc"] },
      { href: "/journals", label: "Journal Entries", icon: NotebookPen, area: "journals", keywords: ["journal", "je", "voucher", "entry"], newHref: "/journals/new", newLabel: "New journal entry" },
      { href: "/payments", label: "Payments", icon: CreditCard, area: "payments", keywords: ["payment", "receipt", "pay", "money in", "money out", "collection", "bank"], newHref: "/payments/new", newLabel: "New payment" },
      { href: "/advances", label: "Party Advances", icon: HandCoins, area: "advances", keywords: ["advance", "advance payment", "advance receipt", "customer advance", "supplier advance", "on account", "adjust advance"], newHref: "/advances/new", newLabel: "New party advance" },
      { href: "/expenses", label: "Expenses", icon: Wallet, area: "expenses", keywords: ["expense", "exp", "spend", "petty cash"], newHref: "/expenses/new", newLabel: "New expense" },

      { section: "Tax", href: "/gst-returns", label: "GST Returns & Exports", icon: Landmark, area: "reports", keywords: ["gst", "gstr-1", "gstr1", "gstr-3b", "gstr3b", "return", "tally", "e-invoice", "export"] },
      { section: "Tax", href: "/tds", label: "TDS", icon: Percent, area: "tds", keywords: ["tds", "tax deducted at source", "194c", "194j", "194q", "194h", "194i", "withholding", "deduction"] },
      { section: "Tax", href: "/tds/challans", label: "TDS Challans", icon: Receipt, area: "tds", keywords: ["tds challan", "challan", "itns 281", "281", "bsr code", "tds payment", "tds deposit"] },
      { section: "Tax", href: "/tds/returns", label: "TDS Returns (26Q)", icon: FileSpreadsheet, area: "tds", keywords: ["26q", "tds return", "quarterly return", "form 16a", "fvu", "traces"] },
      { section: "Tax", href: "/tds/receivable", label: "TDS Receivable", icon: HandCoins, area: "tds", keywords: ["tds receivable", "26as", "tds deducted by customer"] },
      { section: "Tax", href: "/tds/sections", label: "TDS Sections", icon: ListChecks, area: "tds", keywords: ["tds section", "tds rates", "tds threshold", "206aa"] },

      { section: "Reports", href: "/reports/trial-balance", label: "Trial Balance", icon: Scale, area: "reports", keywords: ["tb", "trial balance"] },
      { section: "Reports", href: "/reports/pnl", label: "P&L Statement", icon: BarChart3, area: "reports", keywords: ["profit", "loss", "p&l", "pnl", "income statement"] },
      { section: "Reports", href: "/reports/balance-sheet", label: "Balance Sheet", icon: Sheet, area: "reports", keywords: ["bs", "assets", "liabilities", "equity", "financial position"] },
      { section: "Reports", href: "/reports/general-ledger", label: "General Ledger", icon: BarChart3, area: "reports", keywords: ["gl", "ledger", "account statement"] },
      { section: "Reports", href: "/reports/cash-book", label: "Cash & Bank Book", icon: Banknote, area: "reports", keywords: ["cash book", "bank book", "bank statement", "cash register"] },
      { section: "Reports", href: "/reports/day-book", label: "Day Book", icon: CalendarDays, area: "reports", keywords: ["day book", "daybook", "voucher register", "journal register", "all vouchers"] },
      { section: "Reports", href: "/reports/party-ledger", label: "Party Ledger", icon: Users, area: "reports", keywords: ["party statement", "customer statement", "supplier statement", "ledger", "outstanding"] },
      { section: "Reports", href: "/reports/receivables-aging", label: "Receivables Aging", icon: Hourglass, area: "reports", keywords: ["aging", "ageing", "outstanding", "overdue", "debtors", "collection"] },
      { section: "Reports", href: "/reports/payables-aging", label: "Payables Aging", icon: ClockAlert, area: "reports", keywords: ["payables", "creditors", "bills due", "vendor aging", "supplier ageing", "outstanding to pay"] },
    ],
  },
  {
    id: "analytics", label: "Analytics", icon: TrendingUp,
    items: [
      { href: "/analytics/sales", label: "Sales Analytics", icon: TrendingUp, area: "analytics-sales", keywords: ["sales report", "top customers", "top items", "revenue trend"] },
      { href: "/analytics/inventory", label: "Inventory Analytics", icon: BarChart2, area: "analytics-inventory", keywords: ["stock report", "stock value", "slow moving"] },
      { href: "/analytics/production", label: "Production Analytics", icon: BarChart3, area: "analytics-production", keywords: ["production report", "output", "rejection rate"] },
    ],
  },
  {
    id: "admin", label: "Administration", icon: Settings,
    items: [
      { href: "/users", label: "Users & Roles", icon: Users, area: "users", keywords: ["user", "role", "permission", "login", "staff", "access"] },
      { href: "/departments", label: "Departments", icon: Building2, area: "departments", keywords: ["department", "dh", "team"] },
      { href: "/settings", label: "Settings", icon: Settings, area: "settings", keywords: ["company", "settings", "configuration", "gstin", "profile"] },
      { href: "/settings/numbering", label: "Number Series", icon: Hash, area: "numbering", keywords: ["numbering", "series", "prefix", "sequence", "document number"] },
      // Round 3 controls (the /settings hub links them too)
      { href: "/settings/workflow", label: "Workflow Controls", icon: ToggleRight, area: "settings", keywords: ["approval", "gate", "qc gate", "tolerance", "financial year", "controls", "flags", "maker checker"] },
      { href: "/settings/approvers", label: "Approvers", icon: UserCheck, area: "settings", keywords: ["approval rights", "grants", "po limit", "persona", "maker-checker", "approver"] },
      { href: "/settings/bank", label: "Bank Details", icon: BadgeIndianRupee, area: "settings", keywords: ["bank", "ifsc", "upi", "account number", "bank account"] },
      { href: "/settings/books", label: "Books & Financial Year", icon: BookLock, area: "settings", keywords: ["books lock", "period lock", "lock books", "close year", "year end", "fy close", "reopen books"] },
      { href: "/settings/books/valuation", label: "Stock Valuation", icon: IndianRupee, area: "settings", keywords: ["stock valuation", "revaluation", "inventory value", "valuation rate", "stock value"] },
      { href: "/settings/audit", label: "Audit Log", icon: History, area: "audit-log", keywords: ["audit", "history", "who changed", "log", "changes", "audit trail"] },
    ],
  },
  {
    id: "tools", label: "Tools", icon: Calculator,
    items: [
      { href: "/tools/metal-calculator", label: "Metal Calculator", icon: Calculator, area: "tools", keywords: ["weight", "calculator", "kg", "metal", "steel weight"] },
    ],
  },
];

/** A nav link together with the group it belongs to. */
export type NavHit = NavLink & { groupId: string; groupLabel: string };

export const ALL_NAV_LINKS: NavHit[] = NAV_GROUPS.flatMap((g) =>
  g.items.map((it) => ({ ...it, groupId: g.id, groupLabel: g.label })),
);

const NAV_HREFS = new Set(ALL_NAV_LINKS.map((l) => l.href));
const GROUP_IDS = new Set(NAV_GROUPS.map((g) => g.id));

/**
 * Pages a vendor login may read by module but that send it straight on to /vendor-portal
 * (`if (user.role === "VENDOR") redirect("/vendor-portal")`): vendors have no internal dashboard
 * and no action centre. tests/ux-nav.test.ts checks this list against those page redirects.
 */
export const VENDOR_REDIRECTED_HREFS: readonly string[] = ["/home", "/action-center"];

/** Read access to the link's area, minus the pages that redirect a vendor away. */
export function canSeeNavLink(role: string, link: { href: string; area: string }): boolean {
  if (role === "VENDOR" && VENDOR_REDIRECTED_HREFS.includes(pathOf(link.href))) return false;
  return can(role, link.area, "read");
}

/** Groups filtered to the links this role may open; empty groups are dropped. */
export function navForRole(role: string): NavGroup[] {
  return NAV_GROUPS
    .map((g) => ({ ...g, items: g.items.filter((it) => canSeeNavLink(role, it)) }))
    .filter((g) => g.items.length > 0);
}

export function visibleNavLinks(role: string): NavHit[] {
  return ALL_NAV_LINKS.filter((l) => canSeeNavLink(role, l));
}

function pathOf(href: string): string {
  const i = href.indexOf("?");
  return i === -1 ? href : href.slice(0, i);
}

/**
 * May this role open the create form at `newHref`? Department Heads cannot create jobcards.
 * A path the page map does not know yet falls back to the link's own area (write access).
 */
export function canOpenCreateForm(role: string, newHref: string, fallbackArea?: string): boolean {
  const path = pathOf(newHref);
  if (path === "/jobcards/new") return canCreateJobcard(role);
  const mod = moduleForPath(path) ?? fallbackArea ?? null;
  return mod ? can(role, mod, "write") : false;
}

export type QuickAction = { href: string; label: string; icon: LucideIcon; groupId: string; groupLabel: string; keywords: string[] };

/** "+ New" entries the role may use, one per create form, in nav order. */
export function quickCreateForRole(role: string): QuickAction[] {
  const seen = new Set<string>();
  const out: QuickAction[] = [];
  for (const l of ALL_NAV_LINKS) {
    if (!l.newHref || seen.has(l.newHref)) continue;
    if (!canOpenCreateForm(role, l.newHref, l.area)) continue;
    seen.add(l.newHref);
    out.push({
      href: l.newHref,
      label: l.newLabel ?? `New ${l.label.toLowerCase()}`,
      icon: l.icon,
      groupId: l.groupId,
      groupLabel: l.groupLabel,
      keywords: [l.label, ...(l.keywords ?? [])],
    });
  }
  return out;
}

/* ───────────────────────── matching ───────────────────────── */

type ParamsLike = { get(name: string): string | null } | null | undefined;

/**
 * The nav link for the current route: longest matching path; when a link carries a query
 * (/parties?type=CUSTOMER) the matching query wins on its exact path.
 */
export function matchNav(pathname: string, params?: ParamsLike, links: NavHit[] = ALL_NAV_LINKS): NavHit | undefined {
  let best: NavHit | undefined;
  let bestScore = -1;
  for (const l of links) {
    const qi = l.href.indexOf("?");
    const path = qi === -1 ? l.href : l.href.slice(0, qi);
    const exact = pathname === path;
    const prefix = path !== "/" && pathname.startsWith(`${path}/`);
    if (!exact && !prefix) continue;
    let score = path.length;
    if (qi !== -1) {
      const want = new URLSearchParams(l.href.slice(qi + 1));
      let all = true;
      want.forEach((v, k) => { if ((params?.get(k) ?? null) !== v) all = false; });
      if (exact && all) score += 10_000;
      else score -= 0.5; // a plain link on the same path wins; otherwise the first link of the path
    } else if (exact) score += 5_000;
    if (score > bestScore) { best = l; bestScore = score; }
  }
  return best;
}

/** Lower-cased, accent-free text for matching. */
export function normalizeText(s: string): string {
  return s.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
}

export function queryTokens(q: string): string[] {
  return normalizeText(q).split(/[\s,]+/).map((t) => t.trim()).filter(Boolean);
}

/**
 * Rank how well `query` matches a label (+ extra searchable text). Every token must appear
 * somewhere; lower is better; -1 = no match.
 */
export function matchRank(query: string, label: string, extra: readonly string[] = []): number {
  const tokens = queryTokens(query);
  if (!tokens.length) return 0;
  const l = normalizeText(label);
  const hay = [l, ...extra.map(normalizeText)].join(" \u0001 ");
  for (const t of tokens) if (!hay.includes(t)) return -1;
  const full = normalizeText(query.trim());
  if (l === full) return 0;
  if (l.startsWith(full)) return 1;
  const words = l.split(/[^a-z0-9&]+/).filter(Boolean);
  if (tokens.every((t) => words.some((w) => w.startsWith(t)))) return 2;
  if (tokens.every((t) => l.includes(t))) return 3;
  return 4; // matched through keywords / group
}

export function searchNav<T extends { label: string; keywords?: readonly string[]; groupLabel?: string }>(items: T[], query: string, limit = 50): T[] {
  return items
    .map((it, i) => ({ it, i, r: matchRank(query, it.label, [...(it.keywords ?? []), it.groupLabel ?? ""]) }))
    .filter((x) => x.r >= 0)
    .sort((a, b) => a.r - b.r || a.i - b.i)
    .slice(0, limit)
    .map((x) => x.it);
}

/** Split `text` into plain / matched segments for highlighting the query tokens. */
export function highlightSegments(text: string, query: string): { text: string; match: boolean }[] {
  const tokens = queryTokens(query).filter((t) => t.length > 0);
  if (!tokens.length || !text) return [{ text, match: false }];
  const norm = normalizeText(text);
  // NFKD can change length (e.g. ligatures); fall back to no highlight in that rare case.
  if (norm.length !== text.length) return [{ text, match: false }];
  const mark = new Array<boolean>(text.length).fill(false);
  for (const t of tokens) {
    let from = 0;
    for (;;) {
      const at = norm.indexOf(t, from);
      if (at === -1) break;
      for (let k = at; k < at + t.length; k++) mark[k] = true;
      from = at + t.length;
    }
  }
  const out: { text: string; match: boolean }[] = [];
  for (let i = 0; i < text.length; i++) {
    const last = out[out.length - 1];
    if (last && last.match === mark[i]) last.text += text[i];
    else out.push({ text: text[i], match: mark[i] });
  }
  return out;
}

/**
 * The command palette's "Recent" records minus those a live record-search section already lists
 * (same href), in their original order: one record is shown once, under its search group.
 */
export function withoutLiveDuplicates<T extends { href: string }>(recents: readonly T[], liveHrefs: Iterable<string>): T[] {
  const live = new Set(liveHrefs);
  return recents.filter((r) => !live.has(r.href));
}

/* ───────────────────────── breadcrumbs ───────────────────────── */

export type Crumb = { label: string; href?: string };

const LEAF_LABELS: Record<string, string> = {
  new: "New", edit: "Edit", print: "Print", board: "Board", planner: "Planner", import: "Import", returns: "Returns",
};

function titleCase(seg: string): string {
  return decodeURIComponent(seg).replace(/[-_]+/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
}

/**
 * Intermediate paths that have no page of their own (`*` = one segment): only /processes/<id>/edit,
 * /rfqs/<id>/quotes/new|<quoteId>, /quotations/new/deal/<dealId>/<quotationId> and (round 3)
 * /settings/audit/<entity>/<id> exist. Their crumbs stay plain text instead of linking to a 404.
 * tests/breadcrumb-routes.test.ts checks every crumb link against the real page routes, so a new
 * nested route without a parent page shows up there.
 */
const NO_PAGE_PATHS = ["/processes/*", "/rfqs/*/quotes", "/quotations/new/deal", "/quotations/new/deal/*", "/settings/audit/*"]
  .map((p) => p.split("/").filter(Boolean));

function hasOwnPage(path: string): boolean {
  const segs = path.split("/").filter(Boolean);
  return !NO_PAGE_PATHS.some((p) => p.length === segs.length && p.every((s, i) => s === "*" || s === segs[i]));
}

/**
 * Is `hit` only matchNav's fallback among several links on one path (/parties?type=CUSTOMER and
 * ?type=SUPPLIER) because the URL does not carry its query? Its group and label would then be a
 * guess: /parties/27 may well be a supplier.
 */
function isQueryFallback(hit: NavHit, params: ParamsLike, links: NavHit[]): boolean {
  const qi = hit.href.indexOf("?");
  if (qi === -1) return false;
  const path = hit.href.slice(0, qi);
  if (links.filter((l) => pathOf(l.href) === path).length < 2) return false;
  let all = true;
  new URLSearchParams(hit.href.slice(qi + 1)).forEach((v, k) => { if ((params?.get(k) ?? null) !== v) all = false; });
  return !all;
}

/**
 * Group › Page › leaf (New / Edit / Details …) for the current route. A path shared by several
 * query links, opened without their query, gets one neutral crumb instead ("Parties", no group).
 */
export function breadcrumbsFor(pathname: string, params?: ParamsLike, role?: string): Crumb[] {
  const links = role ? visibleNavLinks(role) : ALL_NAV_LINKS;
  const hit = matchNav(pathname, params, links);
  if (!hit) return [];
  const crumbs: Crumb[] = [];
  const hitPath = pathOf(hit.href);
  const rest = pathname.slice(hitPath.length).split("/").filter(Boolean);
  if (isQueryFallback(hit, params, links)) {
    crumbs.push({ label: titleCase(hitPath.split("/").filter(Boolean).pop() ?? ""), href: rest.length ? hitPath : undefined });
  } else {
    const group = NAV_GROUPS.find((g) => g.id === hit.groupId);
    if (group && !group.flat && group.label !== hit.label) {
      const dash = group.dashboardHref ? group.items.find((it) => it.href === group.dashboardHref) : undefined;
      const dashOk = dash && (!role || canSeeNavLink(role, dash)) && dash.href !== hit.href;
      crumbs.push({ label: group.label, href: dashOk ? dash.href : undefined });
    }
    crumbs.push({ label: hit.label, href: rest.length ? hit.href : undefined });
  }
  rest.forEach((seg, i) => {
    const last = i === rest.length - 1;
    const label = LEAF_LABELS[seg] ?? (/^\d+$/.test(seg) ? "Details" : titleCase(seg));
    const href = `${hitPath}/${rest.slice(0, i + 1).join("/")}`;
    crumbs.push({ label, href: last || !hasOwnPage(href) ? undefined : href });
  });
  return crumbs;
}

/* ───────────────────────── keyboard "g then x" shortcuts ───────────────────────── */

export const GO_SHORTCUTS: Record<string, { href: string; label: string }> = {
  h: { href: "/home", label: "Dashboard" },
  c: { href: "/crm", label: "CRM" },
  p: { href: "/parties", label: "Parties" },
  q: { href: "/quotations", label: "Quotations" },
  i: { href: "/items", label: "Items" },
  o: { href: "/purchase-orders", label: "Purchase Orders" },
  j: { href: "/jobcards", label: "Jobcards" },
  m: { href: "/machines", label: "Machines" },
};

/* ───────────────────────── sidebar preferences (cookie) ───────────────────────── */

/**
 * Stored in a small cookie (not localStorage) so the server renders the sidebar exactly as
 * the user left it — collapsed width, open groups, pins and recents — with no layout shift.
 */
export const NAV_PREFS_COOKIE = "lrn_nav";
export const MAX_FAVOURITES = 12;
export const MAX_RECENTS = 6;

export type NavPrefs = {
  /** Desktop sidebar collapsed to icons. */
  collapsed: boolean;
  /** Group ids the user opened / closed explicitly (otherwise: the active group + defaults). */
  open: string[];
  closed: string[];
  /** Pinned nav hrefs, in pin order. */
  fav: string[];
  /** Recently visited nav hrefs, newest first. */
  recent: string[];
};

export const DEFAULT_NAV_PREFS: NavPrefs = { collapsed: false, open: [], closed: [], fav: [], recent: [] };

function stringList(v: unknown, allowed: Set<string>, max: number): string[] {
  if (!Array.isArray(v)) return [];
  const out: string[] = [];
  for (const x of v) {
    if (typeof x === "string" && allowed.has(x) && !out.includes(x)) out.push(x);
    if (out.length >= max) break;
  }
  return out;
}

/** Parse the prefs cookie; anything unknown or malformed is dropped (never trusted as HTML/hrefs). */
export function parseNavPrefs(raw: string | undefined | null): NavPrefs {
  if (!raw) return { ...DEFAULT_NAV_PREFS };
  let data: unknown = null;
  for (const candidate of [raw, (() => { try { return decodeURIComponent(raw); } catch { return ""; } })()]) {
    if (!candidate) continue;
    try { data = JSON.parse(candidate); break; } catch { /* try the next form */ }
  }
  if (!data || typeof data !== "object") return { ...DEFAULT_NAV_PREFS };
  const d = data as Record<string, unknown>;
  return {
    collapsed: d.c === 1 || d.c === true,
    open: stringList(d.o, GROUP_IDS, GROUP_IDS.size),
    closed: stringList(d.x, GROUP_IDS, GROUP_IDS.size),
    fav: stringList(d.f, NAV_HREFS, MAX_FAVOURITES),
    recent: stringList(d.r, NAV_HREFS, MAX_RECENTS),
  };
}

export function serializeNavPrefs(p: NavPrefs): string {
  const compact: Record<string, unknown> = {};
  if (p.collapsed) compact.c = 1;
  if (p.open.length) compact.o = p.open;
  if (p.closed.length) compact.x = p.closed;
  if (p.fav.length) compact.f = p.fav.slice(0, MAX_FAVOURITES);
  if (p.recent.length) compact.r = p.recent.slice(0, MAX_RECENTS);
  return encodeURIComponent(JSON.stringify(compact));
}

/** Read the prefs from a `document.cookie` string (client side). */
export function navPrefsFromCookieString(cookieString: string): NavPrefs {
  for (const part of cookieString.split(";")) {
    const i = part.indexOf("=");
    if (i === -1) continue;
    if (part.slice(0, i).trim() === NAV_PREFS_COOKIE) return parseNavPrefs(part.slice(i + 1).trim());
  }
  return { ...DEFAULT_NAV_PREFS };
}

