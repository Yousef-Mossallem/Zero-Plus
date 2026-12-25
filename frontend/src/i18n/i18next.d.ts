// frontend/src/i18n/i18next.d.ts
// تعريفات TypeScript: المحرر يقترح أسماء المفاتيح ويحذّر من الغلط.
// en هو المرجع. لما تضيف ملف قسم جديد ضيفه هنا كمان.

import "i18next";

import common from "../locales/en/common.json";
import auth from "../locales/en/auth.json";
import errors from "../locales/en/errors.json";
import nav from "../locales/en/nav.json";
import landing from "../locales/en/landing.json";
import contact from "../locales/en/contact.json";
import legal from "../locales/en/legal.json";
import events from "../locales/en/events.json";
import servers from "../locales/en/servers.json";
import policies from "../locales/en/policies.json";
import reputation from "../locales/en/reputation.json";
import dashboard from "../locales/en/dashboard.json";
import notifications from "../locales/en/notifications.json";
import reports from "../locales/en/reports.json";
import simulation from "../locales/en/simulation.json";
import profile from "../locales/en/profile.json";
import organization from "../locales/en/organization.json";
import team from "../locales/en/team.json";
import behavior from "../locales/en/behavior.json";
import assistant from "../locales/en/assistant.json";

declare module "i18next" {
  interface CustomTypeOptions {
    defaultNS: "common";
    resources: {
      common: typeof common;
      auth: typeof auth;
      errors: typeof errors;
      nav: typeof nav;
      landing: typeof landing;
      contact: typeof contact;
      legal: typeof legal;
      events: typeof events;
      servers: typeof servers;
      policies: typeof policies;
      reputation: typeof reputation;
      dashboard: typeof dashboard;
      notifications: typeof notifications;
      reports: typeof reports;
      simulation: typeof simulation;
      profile: typeof profile;
      behavior: typeof behavior;
      organization: typeof organization;
      team: typeof team;
      assistant: typeof assistant;
    };
  }
}
