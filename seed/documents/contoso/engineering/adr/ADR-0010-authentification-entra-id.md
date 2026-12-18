---
title: ADR-0010 — Authentification par Microsoft Entra ID
lang: fr
acl: [group:engineering]
status: accepted
effective_date: 2026-11-18
owner: Comité d'architecture
---
# ADR-0010 — Authentification par Microsoft Entra ID

Date : 18 novembre 2026. Statut : acceptée.

## Contexte

L'assistant doit appliquer les mêmes droits que les applications sources (SharePoint, Confluence). Les comptes locaux posaient des problèmes de révocation.

## Décision

Les utilisateurs se connectent avec Microsoft Entra ID (OpenID Connect). Les groupes Entra sont synchronisés et utilisés pour filtrer les documents avant la génération de la réponse. Les services utilisent des identités managées, sans secret.

## Conséquences

Un départ de l'entreprise révoque immédiatement l'accès. Les groupes doivent être synchronisés au moins toutes les heures.
