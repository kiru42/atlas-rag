# ---------------------------------------------------------------- PostgreSQL
# Flexible Server with Microsoft Entra authentication only (no password),
# pgvector allow-listed through the azure.extensions server parameter.
resource "azurerm_postgresql_flexible_server" "main" {
  name                          = "psql-${local.base}-${random_string.suffix.result}"
  location                      = local.region
  resource_group_name           = azurerm_resource_group.main.name
  version                       = var.postgres_version
  sku_name                      = var.postgres_sku
  storage_mb                    = var.postgres_storage_mb
  backup_retention_days         = 14
  public_network_access_enabled = !var.enable_private_networking
  delegated_subnet_id           = var.enable_private_networking ? azurerm_subnet.postgres[0].id : null
  private_dns_zone_id           = var.enable_private_networking ? azurerm_private_dns_zone.postgres[0].id : null
  tags                          = local.tags

  authentication {
    active_directory_auth_enabled = true
    password_auth_enabled         = false
    tenant_id                     = data.azurerm_client_config.current.tenant_id
  }

  lifecycle {
    ignore_changes = [zone, high_availability[0].standby_availability_zone]
  }
}

resource "azurerm_postgresql_flexible_server_active_directory_administrator" "admin" {
  server_name         = azurerm_postgresql_flexible_server.main.name
  resource_group_name = azurerm_resource_group.main.name
  tenant_id           = data.azurerm_client_config.current.tenant_id
  object_id           = var.postgres_entra_admin_object_id
  principal_name      = var.postgres_entra_admin_name
  principal_type      = "Group"
}

# Extensions must be allow-listed before CREATE EXTENSION (migration 0001).
resource "azurerm_postgresql_flexible_server_configuration" "extensions" {
  name      = "azure.extensions"
  server_id = azurerm_postgresql_flexible_server.main.id
  value     = "VECTOR,PG_TRGM,PGCRYPTO"
}

resource "azurerm_postgresql_flexible_server_database" "atlas" {
  name      = "atlas"
  server_id = azurerm_postgresql_flexible_server.main.id
  charset   = "UTF8"
  collation = "en_US.utf8"
}

# Public mode only: allow Azure services (Container Apps outbound). In private
# mode the server has no public endpoint at all.
resource "azurerm_postgresql_flexible_server_firewall_rule" "azure_services" {
  count            = var.enable_private_networking ? 0 : 1
  name             = "allow-azure-services"
  server_id        = azurerm_postgresql_flexible_server.main.id
  start_ip_address = "0.0.0.0"
  end_ip_address   = "0.0.0.0"
}

# After apply, an Entra admin maps the managed identities to database roles
# (cannot be done by the azurerm provider):
#
#   SELECT * FROM pgaadauth_create_principal('id-atlas-dev-web', false, false);
#   SELECT * FROM pgaadauth_create_principal('id-atlas-dev-worker', false, false);
#   GRANT atlas_app_role    TO "id-atlas-dev-web";
#   GRANT atlas_worker_role TO "id-atlas-dev-worker";
#
# (atlas_*_role are created by migration 0001.) See README.md, "Azure mode".
