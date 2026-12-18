output "resource_group" {
  value = azurerm_resource_group.main.name
}

output "web_url" {
  value = "https://${azurerm_container_app.web.ingress[0].fqdn}"
}

output "acr_login_server" {
  value = azurerm_container_registry.main.login_server
}

output "postgres_fqdn" {
  value = azurerm_postgresql_flexible_server.main.fqdn
}

output "foundry_endpoint" {
  value = azurerm_cognitive_account.foundry.endpoint
}

output "managed_identities" {
  description = "Names to map to PostgreSQL roles with pgaadauth_create_principal (see postgres.tf)."
  value = {
    web     = azurerm_user_assigned_identity.web.name
    worker  = azurerm_user_assigned_identity.worker.name
    migrate = azurerm_user_assigned_identity.migrate.name
  }
}

output "github_deploy" {
  description = "Values for the GitHub environment variables used by .github/workflows/deploy.yml."
  value = {
    AZURE_CLIENT_ID       = azurerm_user_assigned_identity.deploy.client_id
    AZURE_TENANT_ID       = data.azurerm_client_config.current.tenant_id
    AZURE_SUBSCRIPTION_ID = var.subscription_id
    AZURE_RESOURCE_GROUP  = azurerm_resource_group.main.name
    ACR_NAME              = azurerm_container_registry.main.name
    WEB_APP_NAME          = azurerm_container_app.web.name
    WORKER_APP_NAME       = azurerm_container_app.worker.name
    MIGRATE_JOB_NAME      = azurerm_container_app_job.migrate.name
  }
}
