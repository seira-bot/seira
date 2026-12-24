import { WHATSAPP_DEFAULT_DAILY_LIMIT, type WhatsAppNumberView } from "../../shared/whatsapp-numbers";

/** Made-up numbers and names for the tests. Nothing here is a real number or a real person. */
export const WHATSAPP_NUMBERS_FIXTURE: readonly WhatsAppNumberView[] = [
  {
    id: "n1",
    name: "Shop support",
    phone: "+1 555 0100 101",
    status: { state: "connected" },
    holders: [
      { id: "h1", name: "Customer service", kind: "department", role: "answers", scope: "all", pick: "free" },
      { id: "h2", name: "Rhea", kind: "bot", role: "answers", scope: "chosen", chosenCount: 3 },
      { id: "h3", name: "Seira", kind: "bot", role: "read", scope: "all" },
    ],
    rules: [],
    groups: "mentioned",
    privateCount: 1,
    dailyLimit: WHATSAPP_DEFAULT_DAILY_LIMIT,
  },
  {
    id: "n2",
    name: "Sales",
    phone: "+1 555 0100 202",
    status: { state: "connected" },
    holders: [{ id: "h4", name: "Kiri", kind: "bot", role: "answers", scope: "all" }],
    rules: [],
    groups: "mentioned",
    privateCount: 0,
    dailyLimit: WHATSAPP_DEFAULT_DAILY_LIMIT,
  },
  {
    id: "n3",
    name: "Personal",
    phone: "+1 555 0100 303",
    status: { state: "connected", phoneOfflineDays: 11, unlinkInDays: 3 },
    holders: [{ id: "h5", name: "Seira", kind: "bot", role: "answers", scope: "new" }],
    rules: [],
    groups: "never",
    privateCount: 3,
    dailyLimit: 10,
  },
  {
    id: "n4",
    name: "Warehouse",
    phone: "+1 555 0100 404",
    status: { state: "signed_out" },
    holders: [{ id: "h6", name: "Milo", kind: "bot", role: "send", scope: "chosen", chosenCount: 2 }],
    rules: [],
    groups: "never",
    privateCount: 0,
    dailyLimit: WHATSAPP_DEFAULT_DAILY_LIMIT,
  },
];
