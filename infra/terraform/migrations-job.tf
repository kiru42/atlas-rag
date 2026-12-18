# ---------------------------------------------------------------- migrations job
# Migrations run as a manually triggered Container Apps job with a dedicated
# identity, mapped in PostgreSQL to a role that owns the schema. Neither the
# web nor the worker identity can run DDL.
resource "azurerm_user_assigned_identity" "migrate" {
  name                = "id-${local.base}-migrate"
  location            = local.region
  resource_group_name = azurerm_resource_group.main.name
  tags                = local.tags
}

resource "azurerm_role_assignment" "acr_pull_migrate" {
  scope                = azurerm_container_registry.main.id
  role_definition_name = "AcrPull"
  principal_id         = azurerm_user_assigned_identity.migrate.principal_id
  principal_type       = "ServicePrincipal"
}

resource "azurerm_container_app_job" "migrate" {
  name                         = "caj-${local.base}-migrate"
  location                     = local.region
  resource_group_name          = azurerm_resource_group.main.name
  container_app_environment_id = azurerm_container_app_environment.main.id
  workload_profile_name        = "Consumption"
  replica_timeout_in_seconds   = 1800
  replica_retry_limit          = 0
  tags                         = local.tags

  manual_trigger_config {
    parallelism              = 1
    replica_completion_count = 1
  }

  identity {
    type         = "UserAssigned"
    identity_ids = [azurerm_user_assigned_identity.migrate.id]
  }

  registry {
    server   = azurerm_container_registry.main.login_server
    identity = azurerm_user_assigned_identity.migrate.id
  }

  template {
    container {
      name    = "migrate"
      image   = local.worker_image
      cpu     = 0.5
      memory  = "1Gi"
      command = ["node", "dist/migrate.mjs"]

      env {
        name  = "MIGRATION_DATABASE_URL"
        value = "postgres://${azurerm_user_assigned_identity.migrate.name}@${local.pg_host}:5432/atlas?sslmode=require"
      }
      env {
        name  = "DATABASE_ENTRA_AUTH"
        value = "true"
      }
      env {
        name  = "AZURE_CLIENT_ID"
        value = azurerm_user_assigned_identity.migrate.client_id
      }
    }
  }

  depends_on = [azurerm_role_assignment.acr_pull_migrate]
}

resource "azurerm_role_assignment" "deploy_migrate_job" {
  scope                = azurerm_container_app_job.migrate.id
  role_definition_name = "Contributor"
  principal_id         = azurerm_user_assigned_identity.deploy.principal_id
  principal_type       = "ServicePrincipal"
}
