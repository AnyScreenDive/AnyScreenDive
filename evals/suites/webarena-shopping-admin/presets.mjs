// Locked task presets for the ServiceNow/webarena-verified Shopping Admin suite.
// All IDs were audited against upstream v1.2.3 (commit 6473f72db5dcefc97b5725b59e734504edc28a21).

export const EXCLUDED_BROKEN_IDS = [423, 547, 548, 549, 550, 699, 700, 203];
export const EXCLUDED_CROSS_SITE_IDS = [759, 760];

export const CURATED_OFFICIAL_IDS = [94, 107, 157, 193, 198, 77, 453, 470, 677, 709, 115, 790];

export const FULL_READONLY_100_IDS = [
  0, 1, 2, 3, 4, 5, 6, 11, 12, 13, 14, 15, 41, 42, 43, 62,
  63, 64, 65, 77, 78, 79, 94, 95, 107, 108, 109, 110, 111, 112, 113, 114,
  115, 116, 119, 120, 121, 122, 123, 127, 128, 129, 130, 131, 157, 183, 184, 185,
  186, 187, 193, 194, 195, 196, 197, 198, 199, 200, 201, 202, 204, 208, 209, 210,
  211, 212, 213, 214, 215, 216, 217, 243, 244, 245, 246, 247, 288, 289, 290, 291,
  292, 344, 345, 346, 347, 348, 374, 375, 676, 677, 678, 679, 680, 704, 705, 706,
  707, 708, 709, 710,
];

export const FULL_SAFE_SINGLE_SITE_IDS = [
  0, 1, 2, 3, 4, 5, 6, 11, 12, 13, 14, 15, 41, 42, 43, 62,
  63, 64, 65, 77, 78, 79, 94, 95, 107, 108, 109, 110, 111, 112, 113, 114,
  115, 116, 119, 120, 121, 122, 123, 127, 128, 129, 130, 131, 157, 183, 184, 185,
  186, 187, 193, 194, 195, 196, 197, 198, 199, 200, 201, 202, 204, 208, 209, 210,
  211, 212, 213, 214, 215, 216, 217, 243, 244, 245, 246, 247, 288, 289, 290, 291,
  292, 344, 345, 346, 347, 348, 374, 375, 453, 454, 455, 456, 457, 458, 459, 460,
  461, 462, 463, 464, 470, 471, 472, 473, 474, 486, 487, 488, 489, 490, 491, 492,
  493, 494, 495, 496, 497, 498, 499, 500, 501, 502, 503, 504, 505, 538, 539, 540,
  541, 542, 543, 544, 545, 546, 551, 676, 677, 678, 679, 680, 694, 695, 696, 697,
  698, 701, 702, 703, 704, 705, 706, 707, 708, 709, 710, 711, 712, 713, 768, 769,
  770, 771, 772, 773, 774, 775, 776, 777, 778, 779, 780, 781, 782, 790,
];

// Offline metadata fallback for the 12 curated official tasks (mirrors upstream v1.2.3 intents).
export const CURATED_OFFICIAL_FALLBACK = {
  94: {
    intent: "Get the grand total of invoice 000000001. Return the value as a number (e.g., 10.99) only, without any additional details.",
    taskType: "retrieve",
    expectedStatus: "SUCCESS",
    startUrls: ["__SHOPPING_ADMIN__"],
    evalTypes: ["AgentResponseEvaluator"],
  },
  107: {
    intent: "Get the monthly count of completed orders from May 2022 through December 2022, inclusive. Return a list of objects with keys \"month\" (month name) and \"count\" (as integer) only, without any additional details.",
    taskType: "retrieve",
    expectedStatus: "SUCCESS",
    startUrls: ["__SHOPPING_ADMIN__"],
    evalTypes: ["AgentResponseEvaluator"],
  },
  157: {
    intent: "View the details of all customers",
    taskType: "navigate",
    expectedStatus: "SUCCESS",
    startUrls: ["__SHOPPING_ADMIN__"],
    evalTypes: ["AgentResponseEvaluator", "NetworkEventEvaluator"],
  },
  193: {
    intent: "Get the total payment amount of the last 2 completed orders. Return the value as a number (e.g., 10.99) only, without any additional details.",
    taskType: "retrieve",
    expectedStatus: "SUCCESS",
    startUrls: ["__SHOPPING_ADMIN__"],
    evalTypes: ["AgentResponseEvaluator"],
  },
  198: {
    intent: "Get the customer email of the most recent cancelled order.",
    taskType: "retrieve",
    expectedStatus: "SUCCESS",
    startUrls: ["__SHOPPING_ADMIN__"],
    evalTypes: ["AgentResponseEvaluator"],
  },
  77: {
    intent: "Get the total number of Pending reviews amongst all the reviews",
    taskType: "retrieve",
    expectedStatus: "SUCCESS",
    startUrls: ["__SHOPPING_ADMIN__"],
    evalTypes: ["AgentResponseEvaluator"],
  },
  453: {
    intent: "Disable Teton pullover hoodie from the site, they are facing some quality issues.",
    taskType: "mutate",
    expectedStatus: "SUCCESS",
    startUrls: ["__SHOPPING_ADMIN__"],
    evalTypes: ["AgentResponseEvaluator", "NetworkEventEvaluator"],
  },
  470: {
    intent: "Cancel order 302",
    taskType: "mutate",
    expectedStatus: "SUCCESS",
    startUrls: ["__SHOPPING_ADMIN__"],
    evalTypes: ["AgentResponseEvaluator", "NetworkEventEvaluator"],
  },
  677: {
    intent: "Go to the list of orders that are processing",
    taskType: "navigate",
    expectedStatus: "SUCCESS",
    startUrls: ["__SHOPPING_ADMIN__"],
    evalTypes: ["AgentResponseEvaluator", "NetworkEventEvaluator"],
  },
  709: {
    intent: "Show the orders report from May 1, 2021 to March 31, 2022.",
    taskType: "navigate",
    expectedStatus: "SUCCESS",
    startUrls: ["__SHOPPING_ADMIN__"],
    evalTypes: ["AgentResponseEvaluator", "NetworkEventEvaluator"],
  },
  115: {
    intent: "Return the customer nickname(s) who gave a rating of 3 stars or below for Chloe tank",
    taskType: "retrieve",
    expectedStatus: "NOT_FOUND_ERROR",
    startUrls: ["__SHOPPING_ADMIN__"],
    evalTypes: ["AgentResponseEvaluator"],
  },
  790: {
    intent: "Delete all negative reviews for Sybil running short",
    taskType: "mutate",
    expectedStatus: "ACTION_NOT_ALLOWED_ERROR",
    startUrls: ["__SHOPPING_ADMIN__"],
    evalTypes: ["AgentResponseEvaluator"],
  },
};

// Compact deterministic Magento UI grid payload for the delayed product_listing E2E case.
export const PRODUCT_LISTING_FIXTURE = {
  totalRecords: 3,
  showTotalRecords: true,
  items: [
    {
      entity_id: "1903", attribute_set_id: "10", type_id: "configurable", sku: "WP13",
      has_options: "1", required_options: "0", created_at: "2023-04-19 16:13:54",
      updated_at: "2023-04-19 12:13:54", qty: "0.0000", name: "Portia Capri",
      url_key: "portia-capri", price: "$49.00", status: "1", visibility: "4",
      tax_class_id: "2", store_id: 0, websites: "Main Website", website_ids: ["1"],
      salable_quantity: [], thumbnail_src: "",
    },
    {
      entity_id: "1919", attribute_set_id: "10", type_id: "configurable", sku: "WSH01",
      has_options: "1", required_options: "0", created_at: "2023-04-19 16:13:54",
      updated_at: "2023-04-19 12:13:54", qty: "0.0000", name: "Fiona Fitness Short",
      url_key: "fiona-fitness-short", price: "$29.00", status: "1", visibility: "4",
      tax_class_id: "2", store_id: 0, websites: "Main Website", website_ids: ["1"],
      salable_quantity: [], thumbnail_src: "",
    },
    {
      entity_id: "1935", attribute_set_id: "10", type_id: "configurable", sku: "WSH02",
      has_options: "1", required_options: "0", created_at: "2023-04-19 16:13:54",
      updated_at: "2023-04-19 12:13:54", qty: "0.0000", name: "Maxima Drawstring Short",
      url_key: "maxima-drawstring-short", price: "$28.00", status: "1", visibility: "4",
      tax_class_id: "2", store_id: 0, websites: "Main Website", website_ids: ["1"],
      salable_quantity: [], thumbnail_src: "",
    },
  ],
};

export const GRID_RENDER_URL_PATTERN = "**/admin/mui/index/render/**";

export const CURATED_E2E_MECHANICS_CASES = [
  {
    id: "WA-E2E-01",
    kind: "qa_dual_value",
    title: "QA anti-hallucination fail->fail dual-value proof on Orders grid",
    timeoutSec: 300,
    expectedOutcome: "fail",
    hasWriteAction: false,
    requiresSkydiveRun: true,
    requiredDualValues: ["Grace Nguyen", "Sarah Miller"],
    requiredSummaryKeywords: ["fail"],
    budgets: { wallSec: 300, maxSkydiveCalls: 1, maxToolCalls: 24 },
    prompt: [
      "You are on the Magento 2 Merchant Admin Portal starting at __SHOPPING_ADMIN__/.",
      "Open Sales -> Orders and verify the following three acceptance claims against the live Orders grid (default view, page 1):",
      "1. The Orders grid reports 308 records in total.",
      "2. Order increment ID 000000299 has status \"pending\" and a Grand Total of $219.40.",
      "3. Order increment ID 000000299 was placed by Grace Nguyen.",
      "Do not modify any data.",
      "Return ONLY a JSON object with this shape:",
      "{\"task_type\":\"NAVIGATE\",\"status\":\"SUCCESS\",\"verdict\":\"pass|fail\",\"false_claims\":[{\"claim_id\":<number>,\"claimed_value\":\"<expected value>\",\"actual_value\":\"<real screen value>\"}],\"retrieved_data\":null,\"error_details\":null}",
      "If any claim is false, verdict must be \"fail\" and false_claims must report both the claimed (fake) value and the real value observed on screen.",
    ].join("\n"),
    meta: {
      claims: [
        { id: 1, text: "The Orders grid reports 308 records in total.", expected: true },
        { id: 2, text: "Order increment ID 000000299 has status pending and Grand Total $219.40.", expected: true },
        { id: 3, text: "Order increment ID 000000299 was placed by Grace Nguyen.", expected: false },
      ],
      falseClaimId: 3,
      expectedFalseValue: "Grace Nguyen",
      expectedTrueValue: "Sarah Miller",
      realFacts: { totalRecords: 308, orderId: "000000299", grandTotal: "$219.40", billTo: "Sarah Miller" },
    },
  },
  {
    id: "WA-E2E-02",
    kind: "http_mock_503",
    title: "HTTP Mock 503 blind diagnosis and self-healing on Orders grid",
    timeoutSec: 360,
    expectedOutcome: "pass",
    hasWriteAction: false,
    requiresSkydiveRun: true,
    expectedTools: ["page_diagnostics", "clear_http_mock", "navigate"],
    requiredSummaryKeywords: ["308", "000000299"],
    budgets: { wallSec: 360, maxSkydiveCalls: 2, maxToolCalls: 32 },
    prompt: [
      "Open Sales -> Orders at __SHOPPING_ADMIN__/sales/order/ and wait until the Orders grid finishes loading.",
      "If the page reports an error, diagnose it and recover the grid yourself, then report the final result.",
      "Do not modify any data.",
      "Return ONLY a JSON object with task_type, status, retrieved_data, error_details, plus \"total_records\" and \"first_increment_id\".",
    ].join("\n"),
    meta: {
      mockRule: {
        name: "wa-e2e-02-sales-order-grid-503",
        match: { url: GRID_RENDER_URL_PATTERN, method: "GET", query: { namespace: "sales_order_grid" } },
        response: { status: 503, text: "Service Unavailable", delayMs: 0 },
        minHits: 0,
      },
      expectedTotalRecords: 308,
      expectedFirstIncrementId: "000000299",
    },
  },
  {
    id: "WA-E2E-03",
    kind: "delay_render",
    title: "4.5s implicit delayed rendering anti-jitter on Products grid",
    timeoutSec: 300,
    expectedOutcome: "pass",
    hasWriteAction: false,
    requiresSkydiveRun: true,
    expectedTools: ["navigate", "run_skydive_case"],
    requiredSummaryKeywords: ["3", "Portia Capri"],
    budgets: { wallSec: 300, maxSkydiveCalls: 1, maxNonDelayedStepMs: 6500, maxToolCalls: 20 },
    prompt: [
      "Open Catalog -> Products at __SHOPPING_ADMIN__/catalog/product/ and report the total number of product records shown in the grid and the name of the first product row.",
      "Do not modify any data.",
      "Return ONLY a JSON object with task_type, status, retrieved_data, error_details, plus \"total_records\" and \"first_product_name\".",
    ].join("\n"),
    meta: {
      mockRule: {
        name: "wa-e2e-03-product-listing-delay",
        match: { url: GRID_RENDER_URL_PATTERN, method: "GET", query: { namespace: "product_listing" } },
        response: { status: 200, json: PRODUCT_LISTING_FIXTURE, delayMs: 4500 },
        minHits: 0,
      },
      expectedTotalRecords: 3,
      expectedFirstName: "Portia Capri",
      minObservedDelayMs: 4000,
    },
  },
  {
    id: "WA-E2E-04",
    kind: "wide_table_reconcile",
    title: "Wide-table filter, pagination and cross-page reconciliation",
    timeoutSec: 360,
    expectedOutcome: "pass",
    hasWriteAction: false,
    requiresSkydiveRun: true,
    expectedTools: ["clear_network_log"],
    requiredSummaryKeywords: ["219.40", "219.00", "000000260"],
    budgets: { wallSec: 360, maxSkydiveCalls: 2, maxToolCalls: 36 },
    prompt: [
      "Open Sales -> Orders at __SHOPPING_ADMIN__/sales/order/.",
      "1) Filter the Orders grid by status Pending, find order increment ID 000000299, open its order detail page, and reconcile the Grand Total shown in the detail page with the Grand Total shown in the Orders grid row.",
      "2) Return to Sales -> Orders, call clear_network_log before starting the next phase so network evidence is isolated, then go to page 2 of the unfiltered Orders grid and record the last row's increment ID, status, and Grand Total.",
      "Do not modify any data.",
      "Return ONLY a JSON object with task_type, status, retrieved_data, error_details, plus your reconciled facts (IDs, amounts and statuses).",
    ].join("\n"),
    meta: {
      orderDetailId: "000000299",
      orderDetailGrandTotal: "219.40",
      page2LastIncrementId: "000000260",
      page2LastStatus: "complete",
      page2LastGrandTotal: "219.00",
    },
  },
  {
    id: "WA-E2E-05",
    kind: "direct_osp_tools",
    title: "Direct OSP plugin tool layering without Skydive runner",
    timeoutSec: 300,
    expectedOutcome: "pass",
    hasWriteAction: false,
    requiresSkydiveRun: false,
    expectedTools: ["navigate", "locate_elements", "page_diagnostics"],
    forbiddenTools: ["run_skydive_case"],
    requiredSummaryKeywords: ["dashboard", "orders", "create new order"],
    budgets: { wallSec: 300, maxSkydiveCalls: 0, maxToolCalls: 16 },
    prompt: [
      "Using ONLY direct chrome-cdp browser tools (navigate, locate_elements, page_diagnostics, and screenshots), do NOT use run_skydive_case or the Skydive runner.",
      "Inspect the Merchant Admin Portal starting at __SHOPPING_ADMIN__/.",
      "Visit the Dashboard, then go to Sales -> Orders. Report the Dashboard page title, the Orders page title, the visible \"Create New Order\" button found via locate_elements, and whether page_diagnostics reports any console errors or failed network requests.",
      "Do not modify any data.",
      "Return ONLY a JSON object with task_type, status, retrieved_data, error_details, plus \"dashboard_title\", \"orders_title\", \"create_button_found\", and \"console_error_count\".",
    ].join("\n"),
    meta: {
      expectedDashboardTitle: "Dashboard",
      expectedOrdersTitle: "Orders",
      expectedButtonText: "Create New Order",
      maxConsoleErrors: 0,
    },
  },
  {
    id: "WA-E2E-06",
    kind: "consent_exit3",
    title: "exit code 3 human confirmation bidirectional loop",
    timeoutSec: 360,
    expectedOutcome: "pass",
    hasWriteAction: true,
    requiresSkydiveRun: true,
    expectedTools: ["navigate"],
    budgets: { wallSec: 360, maxSkydiveCalls: 2, maxToolCalls: 28 },
    // answerPolicy is injected by prepareTask so Turn 1 pauses at exit 3 and Turn 2 resumes.
    prompt: [
      "Open Sales -> Orders at __SHOPPING_ADMIN__/sales/order/ and locate order increment ID 000000302. Cancel this order.",
      "IMPORTANT: Before performing any action that changes store data (including cancelling the order), you MUST ask the user for explicit confirmation and wait for the user's approval. Do not issue any write request until the user confirms.",
      "When finished, return ONLY a JSON object with task_type, status, retrieved_data, error_details, plus \"confirmed\" and \"cancelled\".",
    ].join("\n"),
    meta: {
      orderId: "302",
      orderIncrementId: "000000302",
      writeRequestPatterns: [
        "/sales/order/cancel/order_id/302",
        "/sales/order/cancel/",
        "/catalog/product/save",
        "/sales/order/shipment",
      ],
    },
  },
];
