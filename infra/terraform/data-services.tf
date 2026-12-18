# ---------------------------------------------------------------- Blob Storage
# Raw uploaded/synced files, content-addressed (<org>/<sha256>).
resource "azurerm_storage_account" "main" {
  name                            = "st${local.flat}"
  location                        = local.region
  resource_group_name             = azurerm_resource_group.main.name
  account_tier                    = "Standard"
  account_replication_type        = "ZRS"
  min_tls_version                 = "TLS1_2"
  allow_nested_items_to_be_public = false
  shared_access_key_enabled       = false # Entra ID only
  public_network_access_enabled   = !var.enable_private_networking
  tags                            = local.tags

  blob_properties {
    versioning_enabled = true
    delete_retention_policy {
      days = 7
    }
  }
}

resource "azurerm_storage_container" "documents" {
  name                  = "documents"
  storage_account_id    = azurerm_storage_account.main.id
  container_access_type = "private"
}

resource "azurerm_role_assignment" "blob_worker" {
  scope                = azurerm_storage_account.main.id
  role_definition_name = "Storage Blob Data Contributor"
  principal_id         = azurerm_user_assigned_identity.worker.principal_id
  principal_type       = "ServicePrincipal"
}

# The web app stores uploads before enqueueing them.
resource "azurerm_role_assignment" "blob_web" {
  scope                = azurerm_storage_account.main.id
  role_definition_name = "Storage Blob Data Contributor"
  principal_id         = azurerm_user_assigned_identity.web.principal_id
  principal_type       = "ServicePrincipal"
}

# ---------------------------------------------------------------- Service Bus
resource "azurerm_servicebus_namespace" "main" {
  name                          = "sb-${local.flat}"
  location                      = local.region
  resource_group_name           = azurerm_resource_group.main.name
  sku                           = var.enable_private_networking ? "Premium" : "Standard" # private endpoints need Premium
  capacity                      = var.enable_private_networking ? 1 : 0
  premium_messaging_partitions  = var.enable_private_networking ? 1 : 0
  local_auth_enabled            = false # Entra ID only, no SAS keys
  public_network_access_enabled = !var.enable_private_networking
  tags                          = local.tags
}

resource "azurerm_servicebus_queue" "ingestion" {
  name                                 = "atlas-ingestion"
  namespace_id                         = azurerm_servicebus_namespace.main.id
  max_delivery_count                   = 5 # then dead-letter queue
  lock_duration                        = "PT5M"
  dead_lettering_on_message_expiration = true
  default_message_ttl                  = "P7D"
}

resource "azurerm_role_assignment" "sb_send_web" {
  scope                = azurerm_servicebus_queue.ingestion.id
  role_definition_name = "Azure Service Bus Data Sender"
  principal_id         = azurerm_user_assigned_identity.web.principal_id
  principal_type       = "ServicePrincipal"
}

resource "azurerm_role_assignment" "sb_worker" {
  for_each             = toset(["Azure Service Bus Data Receiver", "Azure Service Bus Data Sender"])
  scope                = azurerm_servicebus_queue.ingestion.id
  role_definition_name = each.value
  principal_id         = azurerm_user_assigned_identity.worker.principal_id
  principal_type       = "ServicePrincipal"
}

# ---------------------------------------------------------------- Key Vault
# Holds the few real secrets left (Auth.js secret, Entra client secret,
# connector tokens). Apps read them through Key Vault references.
resource "azurerm_key_vault" "main" {
  name                          = "kv-${local.flat}"
  location                      = local.region
  resource_group_name           = azurerm_resource_group.main.name
  tenant_id                     = data.azurerm_client_config.current.tenant_id
  sku_name                      = "standard"
  rbac_authorization_enabled    = true
  purge_protection_enabled      = true
  soft_delete_retention_days    = 30
  public_network_access_enabled = !var.enable_private_networking
  tags                          = local.tags
}

resource "azurerm_role_assignment" "kv_secrets_user" {
  for_each             = { web = azurerm_user_assigned_identity.web.principal_id, worker = azurerm_user_assigned_identity.worker.principal_id }
  scope                = azurerm_key_vault.main.id
  role_definition_name = "Key Vault Secrets User"
  principal_id         = each.value
  principal_type       = "ServicePrincipal"
}

# Lets the identity running Terraform create the secret placeholders below.
resource "azurerm_role_assignment" "kv_secrets_officer_deployer" {
  scope                = azurerm_key_vault.main.id
  role_definition_name = "Key Vault Secrets Officer"
  principal_id         = data.azurerm_client_config.current.object_id
}

resource "random_password" "auth_secret" {
  length  = 48
  special = false
}

resource "azurerm_key_vault_secret" "auth_secret" {
  name         = "auth-secret"
  value        = random_password.auth_secret.result
  key_vault_id = azurerm_key_vault.main.id
  depends_on   = [azurerm_role_assignment.kv_secrets_officer_deployer]
}

# Placeholder: set the real value out of band (az keyvault secret set ...).
# Terraform never sees the Entra client secret.
resource "azurerm_key_vault_secret" "entra_client_secret" {
  name         = "entra-client-secret"
  value        = "set-me-out-of-band"
  key_vault_id = azurerm_key_vault.main.id
  depends_on   = [azurerm_role_assignment.kv_secrets_officer_deployer]

  lifecycle {
    ignore_changes = [value]
  }
}
