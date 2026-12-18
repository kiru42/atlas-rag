data "azurerm_client_config" "current" {}

resource "random_string" "suffix" {
  length  = 5
  upper   = false
  special = false
}

locals {
  base   = "${var.name}-${var.environment}"
  flat   = "${var.name}${var.environment}${random_string.suffix.result}" # for globally unique names without dashes
  tags   = merge(var.tags, { environment = var.environment })
  region = var.location
}

resource "azurerm_resource_group" "main" {
  name     = "rg-${local.base}"
  location = local.region
  tags     = local.tags
}

# ---------------------------------------------------------------- observability
resource "azurerm_log_analytics_workspace" "main" {
  name                = "log-${local.base}"
  location            = local.region
  resource_group_name = azurerm_resource_group.main.name
  sku                 = "PerGB2018"
  retention_in_days   = 30
  tags                = local.tags
}

resource "azurerm_application_insights" "main" {
  name                = "appi-${local.base}"
  location            = local.region
  resource_group_name = azurerm_resource_group.main.name
  workspace_id        = azurerm_log_analytics_workspace.main.id
  application_type    = "web"
  tags                = local.tags
}

# ---------------------------------------------------------------- identities
# One user-assigned identity per app: the web app reads, the worker writes.
# No keys or connection strings with secrets are handed to the containers.
resource "azurerm_user_assigned_identity" "web" {
  name                = "id-${local.base}-web"
  location            = local.region
  resource_group_name = azurerm_resource_group.main.name
  tags                = local.tags
}

resource "azurerm_user_assigned_identity" "worker" {
  name                = "id-${local.base}-worker"
  location            = local.region
  resource_group_name = azurerm_resource_group.main.name
  tags                = local.tags
}

# Identity used by GitHub Actions (OIDC federation, see github-oidc.tf).
resource "azurerm_user_assigned_identity" "deploy" {
  name                = "id-${local.base}-deploy"
  location            = local.region
  resource_group_name = azurerm_resource_group.main.name
  tags                = local.tags
}

# ---------------------------------------------------------------- registry
resource "azurerm_container_registry" "main" {
  name                = "acr${local.flat}"
  location            = local.region
  resource_group_name = azurerm_resource_group.main.name
  sku                 = "Basic"
  admin_enabled       = false
  tags                = local.tags
}

resource "azurerm_role_assignment" "acr_pull" {
  for_each             = { web = azurerm_user_assigned_identity.web.principal_id, worker = azurerm_user_assigned_identity.worker.principal_id }
  scope                = azurerm_container_registry.main.id
  role_definition_name = "AcrPull"
  principal_id         = each.value
  principal_type       = "ServicePrincipal"
}

resource "azurerm_role_assignment" "acr_push_deploy" {
  scope                = azurerm_container_registry.main.id
  role_definition_name = "AcrPush"
  principal_id         = azurerm_user_assigned_identity.deploy.principal_id
  principal_type       = "ServicePrincipal"
}
