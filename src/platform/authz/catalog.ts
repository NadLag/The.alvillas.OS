import { permissionKey, type Action, type DataClass } from "@/platform/authz/authorize";

export const permissionActions = [
  "view",
  "create",
  "edit",
  "void",
  "approve",
  "reject",
  "assign",
  "validate",
  "export",
  "pay",
  "reconcile",
  "configure",
  "override"
] as const satisfies readonly Action[];

export const permissionResources = [
  "organization",
  "lead",
  "onboarding",
  "identity",
  "team_member",
  "staff_compensation",
  "employee_payable",
  "company_expense",
  "property_finance",
  "service_allocation",
  "bank_statement",
  "receivable",
  "staff_document",
  "document",
  "document_template",
  "document_instance",
  "signature",
  "role",
  "permission",
  "field_policy",
  "region",
  "city",
  "owner",
  "supplier",
  "supplier_invoice",
  "property",
  "reservation",
  "guest",
  "guest_hub",
  "guest_hub_profile",
  "guest_hub_stay_details",
  "guest_hub_identity_documents",
  "guest_hub_house_rules",
  "guest_hub_service_orders",
  "guest_hub_agreement",
  "task",
  "issue",
  "asset",
  "asset_cost",
  "service",
  "service_order",
  "inventory_item",
  "inventory_location",
  "inventory_movement",
  "wallet",
  "cash_collection",
  "expense",
  "financial_transaction",
  "financial_attachment",
  "owner_portal",
  "owner_portal_property",
  "owner_statement",
  "company_ledger",
  "report",
  "audit_log",
  "config_rule"
] as const;

export type PermissionResource = (typeof permissionResources)[number];

export type PermissionCatalogEntry = {
  key: string;
  resource: PermissionResource;
  action: Action;
  description: string;
};

function describePermission(resource: PermissionResource, action: Action): string {
  return `${action} ${resource.replaceAll("_", " ")}`;
}

export const permissionCatalog: PermissionCatalogEntry[] = permissionResources.flatMap((resource) =>
  permissionActions.map((action) => ({
    key: permissionKey(resource, action),
    resource,
    action,
    description: describePermission(resource, action)
  }))
);

function permissionsFor(
  resources: readonly PermissionResource[],
  actions: readonly Action[]
): string[] {
  return resources.flatMap((resource) => actions.map((action) => permissionKey(resource, action)));
}

const operationalFull = permissionsFor(
  ["property", "reservation", "guest", "task", "issue", "service"],
  ["view", "create", "edit", "assign", "validate"]
);

const geographyView = permissionsFor(["region", "city"], ["view"]);

const financeFull = permissionsFor(
  ["financial_transaction", "financial_attachment", "wallet", "cash_collection", "expense", "supplier_invoice", "employee_payable", "company_expense", "property_finance", "service_allocation", "bank_statement", "owner_statement", "company_ledger", "report"],
  ["view", "create", "edit", "void", "approve", "reject", "export", "pay", "reconcile"]
);

const ownerPortalPermissions = [
  permissionKey("owner_portal", "view"),
  permissionKey("owner_portal_property", "view"),
  permissionKey("owner_statement", "view"),
  permissionKey("owner_statement", "export"),
  permissionKey("expense", "view"), permissionKey("expense", "approve"), permissionKey("expense", "reject"),
  permissionKey("supplier_invoice", "view"), permissionKey("supplier_invoice", "approve"), permissionKey("supplier_invoice", "reject")
];

export type StandardRoleKey =
  | "admin"
  | "operations_manager"
  | "property_manager"
  | "co_host"
  | "field_staff"
  | "housekeeper"
  | "pool_technician"
  | "gardener"
  | "maintenance"
  | "chef"
  | "driver"
  | "qa_inspector"
  | "finance"
  | "accountant"
  | "procurement"
  | "guest_experience"
  | "revenue_manager"
  | "regional_manager"
  | "contractor"
  | "temporary_worker"
  | "owner"
  | "owner_representative";

export type StandardRoleTemplate = {
  key: StandardRoleKey;
  name: string;
  description: string;
  permissions: readonly string[];
  mfaRequired: boolean;
};

export const standardRoleTemplates: readonly StandardRoleTemplate[] = [
  {
    key: "admin",
    name: "Administrator",
    description: "Organization-wide administration, role management, finance, exports and overrides.",
    permissions: permissionCatalog.map((permission) => permission.key),
    mfaRequired: true
  },
  {
    key: "operations_manager",
    name: "Operations Manager",
    description: "Full scoped operational control without default financial visibility.",
    permissions: [
      "asset:view", "asset:create", "asset:edit",...geographyView, ...operationalFull, permissionKey("owner", "view")],
    mfaRequired: false
  },
  {
    key: "property_manager",
    name: "Property Manager",
    description: "Full assigned-property operations, reservations and guest visibility.",
    permissions: operationalFull,
    mfaRequired: false
  },
  {
    key: "co_host",
    name: "Co-host",
    description: "Assigned-property reservations, guests, tasks, issues and services without finance.",
    permissions: permissionsFor(
      ["property", "reservation", "guest", "task", "issue", "service"],
      ["view", "create", "edit"]
    ),
    mfaRequired: false
  },
  {
    key: "field_staff",
    name: "Field Staff",
    description: "General assigned field jobs and own task updates.",
    permissions: [
      "asset:view", "asset:create", "asset:edit",permissionKey("task", "view"), permissionKey("task", "edit")],
    mfaRequired: false
  },
  {
    key: "housekeeper",
    name: "Housekeeper",
    description: "Assigned field jobs and own task updates.",
    permissions: [permissionKey("task", "view"), permissionKey("task", "edit")],
    mfaRequired: false
  },
  {
    key: "pool_technician",
    name: "Pool Technician",
    description: "Assigned pool jobs and own task updates.",
    permissions: [permissionKey("task", "view"), permissionKey("task", "edit")],
    mfaRequired: false
  },
  {
    key: "gardener",
    name: "Gardener",
    description: "Assigned garden jobs and own task updates.",
    permissions: [permissionKey("task", "view"), permissionKey("task", "edit")],
    mfaRequired: false
  },
  {
    key: "maintenance",
    name: "Maintenance",
    description: "Assigned maintenance work orders and own estimates.",
    permissions: [
      permissionKey("task", "view"),
      permissionKey("task", "edit"),
      permissionKey("issue", "view"),
      permissionKey("issue", "edit")
    ],
    mfaRequired: false
  },
  {
    key: "chef",
    name: "Chef",
    description: "Assigned food service orders, menu work and own compensation.",
    permissions: [
      permissionKey("task", "view"),
      permissionKey("task", "edit"),
      permissionKey("service", "view"),
      permissionKey("service", "edit")
    ],
    mfaRequired: false
  },
  {
    key: "driver",
    name: "Driver",
    description: "Assigned transfers and own cash collection work.",
    permissions: [permissionKey("task", "view"), permissionKey("task", "edit"), permissionKey("cash_collection", "view"), permissionKey("cash_collection", "create")],
    mfaRequired: false
  },
  {
    key: "qa_inspector",
    name: "QA Inspector",
    description: "Inspections, issues and audited task validation for assigned scope.",
    permissions: [
      permissionKey("property", "view"),
      permissionKey("task", "view"),
      permissionKey("task", "validate"),
      permissionKey("issue", "view"),
      permissionKey("issue", "create"),
      permissionKey("issue", "edit")
    ],
    mfaRequired: false
  },
  {
    key: "finance",
    name: "Finance",
    description: "Organization financial operations without role administration.",
    permissions: [
      "asset:view", "asset_cost:view",
      permissionKey("identity", "view"),
      permissionKey("owner", "view"),
      permissionKey("property", "view"),
      permissionKey("reservation", "view"),
      ...permissionsFor(["supplier"], ["view", "create", "edit", "export"]),
      permissionKey("staff_compensation", "view"),
      ...financeFull
    ],
    mfaRequired: true
  },
  {
    key: "accountant",
    name: "Accountant",
    description: "Audited read/export financial access for accounting review.",
    permissions: permissionsFor(
      ["financial_transaction", "owner_statement", "company_ledger", "property_finance", "service_allocation", "bank_statement", "supplier", "supplier_invoice", "report"],
      ["view", "export"]
    ),
    mfaRequired: true
  },
  {
    key: "procurement",
    name: "Procurement",
    description: "Supplier, inventory and purchase visibility without owner ledgers.",
    permissions: [
      "asset:view", "asset_cost:view",
      ...permissionsFor(["supplier"], ["view", "create", "edit"]),
      permissionKey("property", "view"),
      permissionKey("task", "view"),
      permissionKey("service", "view"),
      permissionKey("financial_transaction", "view")
    ],
    mfaRequired: false
  },
  {
    key: "guest_experience",
    name: "Guest Experience",
    description: "Assigned-property guest, service and hub work without ledgers.",
    permissions: permissionsFor(["reservation", "guest", "service"], ["view", "create", "edit"]),
    mfaRequired: false
  },
  {
    key: "revenue_manager",
    name: "Revenue Manager",
    description: "Revenue KPIs and reservation/rate analysis without expenses or payables.",
    permissions: [
      permissionKey("property", "view"),
      permissionKey("reservation", "view"),
      permissionKey("financial_transaction", "view"),
      permissionKey("report", "view"),
      permissionKey("report", "export")
    ],
    mfaRequired: true
  },
  {
    key: "regional_manager",
    name: "Regional Manager",
    description: "Scoped regional operations with optional scope-level finance grants.",
    permissions: [
      "asset:view", "asset:create", "asset:edit",...geographyView, ...operationalFull, permissionKey("owner", "view"), permissionKey("report", "view")],
    mfaRequired: false
  },
  {
    key: "contractor",
    name: "Contractor",
    description: "Explicit expiring job access only.",
    permissions: [permissionKey("task", "view"), permissionKey("task", "edit")],
    mfaRequired: false
  },
  {
    key: "temporary_worker",
    name: "Temporary Worker",
    description: "Time-boxed explicit job access only.",
    permissions: [permissionKey("task", "view"), permissionKey("task", "edit")],
    mfaRequired: false
  },
  {
    key: "owner",
    name: "Owner",
    description: "Own-property owner portal, statements and approvals only.",
    permissions: ownerPortalPermissions,
    mfaRequired: false
  },
  {
    key: "owner_representative",
    name: "Owner Representative",
    description: "Delegated owner access as recorded and revocable.",
    permissions: ownerPortalPermissions.filter(permission => permission !== permissionKey("owner_statement", "view")),
    mfaRequired: false
  }
];

export const standardRoles = standardRoleTemplates;
export const standardRoleKeys = standardRoleTemplates.map((role) => role.key) as [
  StandardRoleKey,
  ...StandardRoleKey[]
];

export const standardPermissions = [...new Set(standardRoleTemplates.flatMap((role) => role.permissions))];

export type FieldPolicyCatalogEntry = {
  resource: PermissionResource;
  field: string;
  dataClass: DataClass;
  requiredPermission: string;
  mask: "placeholder" | "omit";
};

export const fieldPolicyCatalog: readonly FieldPolicyCatalogEntry[] = [
  ...(["id","reservationId","propertyId","checkIn","checkOut","expiresAt","createdAt","state","timezone","locale","home","reference","originalCreator","canRevoke","canManageProfile","canManageStayDetails","canManageIdentityDocuments","canManageHouseRules","canManageServiceOrders","canManageAgreement","canReadAgreementHistory","deliveryChannels","lastOpenedAt","emailStatus","replayed","reviewFingerprint","items","next"] as const).map<FieldPolicyCatalogEntry>(field=>({resource:"guest_hub",field,dataClass:"guest",requiredPermission:permissionKey("guest_hub","view"),mask:"omit"})),
  {resource:"guest_hub",field:"token",dataClass:"sensitive",requiredPermission:permissionKey("guest_hub","create"),mask:"omit"},
  {resource:"guest_hub",field:"recoveryKey",dataClass:"sensitive",requiredPermission:permissionKey("guest_hub","create"),mask:"omit"},
  ...(["id","linkId","grantId","reservationId","propertyId","version","previousRevisionId","createdAt","expiresAt","decision","replayed","recorded","idempotencyKey","reviewFingerprint","allowedFields","requiredFields","notice","requireAcknowledgement","canGrant","canWithdraw"] as const).map<FieldPolicyCatalogEntry>(field=>({resource:"guest_hub_profile",field,dataClass:"guest",requiredPermission:permissionKey("guest_hub_profile","view"),mask:"omit"})),
  {resource:"guest_hub_profile",field:"values",dataClass:"personal",requiredPermission:permissionKey("guest_hub_profile","view"),mask:"omit"},
  ...(["id","linkId","grantId","reservationId","propertyId","version","createdAt","expiresAt","decision","replayed","recorded","idempotencyKey","reviewFingerprint","canGrant","canWithdraw","previousCaptureId","captureCount","maxCaptures","notice","requireAcknowledgement","requiredKinds","documentKinds","acknowledged"] as const).map<FieldPolicyCatalogEntry>(field=>({resource:"guest_hub_identity_documents",field,dataClass:"guest",requiredPermission:permissionKey("guest_hub_identity_documents","view"),mask:"omit"})),
  {resource:"guest_hub_identity_documents",field:"files",dataClass:"personal",requiredPermission:permissionKey("guest_hub_identity_documents","view"),mask:"omit"},
  ...(["captureId","fileId","kind","part","state","currentCapture","publishedAt"]as const).map<FieldPolicyCatalogEntry>(field=>({resource:"guest_hub_identity_documents",field,dataClass:"personal",requiredPermission:permissionKey("guest_hub_identity_documents","view"),mask:"omit"})),
  {resource:"guest_hub_identity_documents",field:"originalCapture",dataClass:"personal",requiredPermission:permissionKey("guest_hub_identity_documents","view"),mask:"omit"},
  ...(["id","linkId","grantId","reservationId","propertyId","version","previousAcceptanceId","createdAt","expiresAt","decision","replayed","recorded","idempotencyKey","reviewFingerprint","canGrant","canWithdraw","notice","content","editionFingerprint","requestedLocale","displayedLocale","currentEdition","locale","acknowledged"]as const).map<FieldPolicyCatalogEntry>(field=>({resource:"guest_hub_house_rules",field,dataClass:"guest",requiredPermission:permissionKey("guest_hub_house_rules","view"),mask:"omit"})),
  ...(["id","linkId","reservationId","propertyId","version","createdAt","expiresAt","decision","replayed","recorded","idempotencyKey","reviewFingerprint","canGrant","canWithdraw"]as const).map<FieldPolicyCatalogEntry>(field=>({resource:"guest_hub_service_orders",field,dataClass:"guest",requiredPermission:permissionKey("guest_hub_service_orders","view"),mask:"omit"})),
  ...(["items","next","selection","title","totalAmount","currency","quoteRequired","chefMenu","category","notice","orderId","state"]as const).map<FieldPolicyCatalogEntry>(field=>({resource:"guest_hub_service_orders",field,dataClass:"guest",requiredPermission:permissionKey("guest_hub_service_orders","view"),mask:"omit"})),
  {resource:"guest_hub_house_rules",field:"currentAcceptance",dataClass:"personal",requiredPermission:permissionKey("guest_hub_house_rules","view"),mask:"omit"},
  ...(["id","linkId","releaseId","reservationId","propertyId","version","createdAt","expiresAt","decision","replayed","recorded","idempotencyKey","reviewFingerprint","canGrant","canWithdraw","preparationId","requestedLocale","documentLocale","currentAgreement","locale","acknowledged","state"]as const).map<FieldPolicyCatalogEntry>(field=>({resource:"guest_hub_agreement",field,dataClass:"guest",requiredPermission:permissionKey("guest_hub_agreement","view"),mask:"omit"})),
  ...(["original","notice","progress","currentRequest","items","next"]as const).map<FieldPolicyCatalogEntry>(field=>({resource:"guest_hub_agreement",field,dataClass:"personal",requiredPermission:permissionKey("guest_hub_agreement","view"),mask:"omit"})),
  ...(["items","next"]as const).map<FieldPolicyCatalogEntry>(field=>({resource:"guest_hub_house_rules",field,dataClass:"personal",requiredPermission:permissionKey("guest_hub_house_rules","view"),mask:"omit"})),
  ...(["id","linkId","grantId","reservationId","propertyId","version","previousRevisionId","createdAt","expiresAt","decision","replayed","recorded","idempotencyKey","reviewFingerprint","allowedFields","requiredFields","notice","requireAcknowledgement","canGrant","canWithdraw","timezone","dateWindows","methods"] as const).map<FieldPolicyCatalogEntry>(field=>({resource:"guest_hub_stay_details",field,dataClass:"guest",requiredPermission:permissionKey("guest_hub_stay_details","view"),mask:"omit"})),
  ...(["values","resolved"] as const).map<FieldPolicyCatalogEntry>(field=>({resource:"guest_hub_stay_details",field,dataClass:"personal",requiredPermission:permissionKey("guest_hub_stay_details","view"),mask:"omit"})),
  ...(["fields","ownerContact","phone","email","location","objectives","notes","referralContact","stageHistory","profileHistory","workHistory","original"] as const).map<FieldPolicyCatalogEntry>(field=>({resource:"lead",field,dataClass:"personal",requiredPermission:permissionKey("lead","view"),mask:"omit"})),
  ...(["account","statement","lines","items","rowCount","reviewFingerprint","next","summary"] as const).map<FieldPolicyCatalogEntry>(field => ({ resource: "bank_statement", field, dataClass: "financial", requiredPermission: permissionKey("bank_statement", "view"), mask: "placeholder" })),
  ...(["source","parts","taxes","providerCosts","ownerAmounts","snapshot","history","amount","currency","next","items"]as const).map<FieldPolicyCatalogEntry>(field=>({resource:"service_allocation",field,dataClass:"financial",requiredPermission:permissionKey("service_allocation","view"),mask:"placeholder"})),
  ...(["accounts","items","currency","next","fingerprint","rowCount"]as const).map<FieldPolicyCatalogEntry>(field=>({resource:"property_finance",field,dataClass:"financial",requiredPermission:permissionKey("property_finance","view"),mask:"placeholder"})),
  ...(["purpose", "currency", "fromOn", "toOn", "timezone", "total", "lines", "history", "baseCurrency", "currencies", "month", "policy", "reviewFingerprint", "lineCount", "next", "items"] as const).map<FieldPolicyCatalogEntry>(field => ({ resource: "employee_payable", field, dataClass: "financial", requiredPermission: permissionKey("employee_payable", "view"), mask: "placeholder" })),
  ...(["amount", "currency", "purpose", "invoiceNumber", "issuedOn", "dueOn", "lines", "history"] as const).map<FieldPolicyCatalogEntry>(field => ({ resource: "supplier_invoice", field, dataClass: "financial", requiredPermission: permissionKey("supplier_invoice", "view"), mask: "placeholder" })),
  { resource: "supplier_invoice", field: "supplierName", dataClass: "personal", requiredPermission: permissionKey("supplier", "view"), mask: "placeholder" },
  ...(["contactName", "email", "phone", "address", "externalReference"] as const).map<FieldPolicyCatalogEntry>(field => ({ resource: "supplier", field, dataClass: "personal", requiredPermission: permissionKey("supplier", "view"), mask: "placeholder" })),
  ...(["openingBalance", "periodCredits", "periodDebits", "periodResult", "closingBalance", "accounts", "lines"] as const).map<FieldPolicyCatalogEntry>(field => ({ resource: "company_ledger", field, dataClass: "financial", requiredPermission: permissionKey("company_ledger", "view"), mask: "placeholder" })),
  ...(["currency","openingBalance","periodDebits","periodCredits","closingBalance","rowCount","accounts","assignment","collection","source"] as const).map<FieldPolicyCatalogEntry>(field=>({resource:"receivable",field,dataClass:"financial",requiredPermission:permissionKey("receivable","view"),mask:"placeholder"})),
  ...(["openingBalance","periodCredits","periodDebits","bucketTotals","funds"] as const).map<FieldPolicyCatalogEntry>(field=>({resource:"owner_statement",field,dataClass:"financial",requiredPermission:permissionKey("owner_statement","view"),mask:"placeholder"})),
  ...(["amount","currency","mode","reason","effectiveFrom"] as const).map<FieldPolicyCatalogEntry>(field=>({resource:"staff_compensation",field,dataClass:"financial",requiredPermission:permissionKey("staff_compensation","view"),mask:"placeholder"})),
  { resource: "wallet", field: "balances", dataClass: "financial", requiredPermission: permissionKey("wallet", "view"), mask: "placeholder" },
  { resource: "wallet", field: "movements", dataClass: "financial", requiredPermission: permissionKey("wallet", "view"), mask: "placeholder" },
  {
    resource: "reservation",
    field: "totalAmount",
    dataClass: "financial",
    requiredPermission: permissionKey("financial_transaction", "view"),
    mask: "placeholder"
  },
  {
    resource: "reservation",
    field: "revenue",
    dataClass: "financial",
    requiredPermission: permissionKey("financial_transaction", "view"),
    mask: "placeholder"
  },
  {
    resource: "reservation",
    field: "ownerPayout",
    dataClass: "financial",
    requiredPermission: permissionKey("owner_statement", "view"),
    mask: "placeholder"
  },
  {
    resource: "reservation",
    field: "guestEmail",
    dataClass: "guest",
    requiredPermission: permissionKey("guest", "view"),
    mask: "placeholder"
  },
  {
    resource: "reservation",
    field: "guestPhone",
    dataClass: "guest",
    requiredPermission: permissionKey("guest", "view"),
    mask: "placeholder"
  },
  {
    resource: "financial_transaction",
    field: "amount",
    dataClass: "financial",
    requiredPermission: permissionKey("financial_transaction", "view"),
    mask: "placeholder"
  },
  {
    resource: "financial_transaction",
    field: "ledgerAccountCode",
    dataClass: "financial",
    requiredPermission: permissionKey("financial_transaction", "view"),
    mask: "placeholder"
  },
  {
    resource: "financial_transaction",
    field: "ownerProfitability",
    dataClass: "financial",
    requiredPermission: permissionKey("owner_statement", "view"),
    mask: "placeholder"
  },
  {
    resource: "financial_transaction",
    field: "alvillasProfit",
    dataClass: "financial",
    requiredPermission: permissionKey("company_ledger", "view"),
    mask: "placeholder"
  },
  {
    resource: "owner_statement",
    field: "lines",
    dataClass: "financial",
    requiredPermission: permissionKey("owner_statement", "view"),
    mask: "placeholder"
  },
  {
    resource: "owner_statement",
    field: "closingBalance",
    dataClass: "financial",
    requiredPermission: permissionKey("owner_statement", "view"),
    mask: "placeholder"
  },
  {
    resource: "owner_statement",
    field: "internalLocationCode",
    dataClass: "sensitive",
    requiredPermission: permissionKey("company_ledger", "view"),
    mask: "omit"
  },
  {
    resource: "owner_statement",
    field: "ownerBankDetails",
    dataClass: "sensitive",
    requiredPermission: permissionKey("owner_statement", "view"),
    mask: "omit"
  },
  {
    resource: "wallet",
    field: "balance",
    dataClass: "financial",
    requiredPermission: permissionKey("wallet", "view"),
    mask: "placeholder"
  },
  {
    resource: "property",
    field: "ownerProfitability",
    dataClass: "financial",
    requiredPermission: permissionKey("financial_transaction", "view"),
    mask: "placeholder"
  },
  {
    resource: "property",
    field: "bankAccount",
    dataClass: "sensitive",
    requiredPermission: permissionKey("financial_transaction", "view"),
    mask: "omit"
  },
  {
    resource: "task",
    field: "staffCompensation",
    dataClass: "personal",
    requiredPermission: permissionKey("wallet", "view"),
    mask: "placeholder"
  },
  {
    resource: "service",
    field: "supplierCost",
    dataClass: "financial",
    requiredPermission: permissionKey("financial_transaction", "view"),
    mask: "placeholder"
  },
  {
    resource: "guest",
    field: "passportUrl",
    dataClass: "sensitive",
    requiredPermission: permissionKey("guest", "view"),
    mask: "omit"
  }
];
