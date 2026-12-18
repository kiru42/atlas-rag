/**
 * ⚠ DEMO FIXTURE — hand-written bilingual concept lexicon.
 *
 * Neural embedding models learn that "télétravail" and "remote work" mean the
 * same thing from billions of sentences. A hashed n-gram embedder cannot. This
 * tiny, explicit table lets the local demo illustrate cross-language retrieval
 * without pretending to be a real model. It is used ONLY by the demo embedder
 * and demo answerer, never in azure mode.
 */
import { stripAccents } from "@/lib/text/terms";

export const DEMO_CONCEPTS: Record<string, RegExp> = {
  remote_work: /\b(remote(?:ly)?|telework\w*|teletravail|work(?:ing)? from home|wfh|travail a distance|hybrid work)\b/,
  vacation: /\b(vacations?|holidays?|paid time off|pto|annual leave|conges?(?: payes)?|vacances|jours? de repos)\b/,
  deployment: /\b(deploy\w*|deploiement\w*|deployer|mise en production|rollout|rollback|release pipeline)\b/,
  security: /\b(security|securite|mfa|multi-factor|authentification|vpn)\b/,
  password: /\b(passwords?|mots? de passe|passphrase)\b/,
  sales: /\b(sales|revenues?|ventes?|chiffre d.affaires|turnover)\b/,
  expense: /\b(expenses?|notes? de frais|reimburse\w*|rembourse\w*|allowance|indemnite\w*)\b/,
  salary: /\b(salar(?:y|ies)|salaires?|compensation|remuneration|pay bands?|grilles? salariales?)\b/,
  incident: /\b(incidents?|outages?|pannes?|on-call|astreinte)\b/,
  architecture: /\b(adr|architecture decisions?|decisions? d.architecture|architecture)\b/,
  equipment: /\b(laptops?|ordinateurs? portables?|equipment|equipement|monitors?|ecrans?)\b/,
  release: /\b(releases?|blockers?|bloquants?|livraisons?)\b/,
  policy: /\b(polic(?:y|ies)|politiques?|charte|reglement)\b/,
};

export function conceptsIn(text: string): string[] {
  const normalized = stripAccents(text.toLowerCase());
  return Object.entries(DEMO_CONCEPTS)
    .filter(([, re]) => re.test(normalized))
    .map(([name]) => name);
}
