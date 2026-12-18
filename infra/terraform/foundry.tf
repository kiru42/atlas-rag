# ---------------------------------------------------------------- Microsoft Foundry
# A Foundry (AI Services) resource with one chat and one embedding deployment.
# Keys are disabled: the apps authenticate with their managed identity
# (role "Cognitive Services OpenAI User").
resource "azurerm_cognitive_account" "foundry" {
  name                          = "ais-${local.flat}"
  location                      = local.region
  resource_group_name           = azurerm_resource_group.main.name
  kind                          = "AIServices"
  sku_name                      = "S0"
  custom_subdomain_name         = "ais-${local.flat}"
  local_auth_enabled            = false
  public_network_access_enabled = !var.enable_private_networking
  tags                          = local.tags

  identity {
    type = "SystemAssigned"
  }
}

resource "azurerm_cognitive_deployment" "chat" {
  name                 = "chat"
  cognitive_account_id = azurerm_cognitive_account.foundry.id

  model {
    format  = "OpenAI"
    name    = var.foundry_chat_model.name
    version = var.foundry_chat_model.version
  }

  sku {
    name     = var.foundry_chat_model.sku
    capacity = var.foundry_chat_model.capacity
  }
}

resource "azurerm_cognitive_deployment" "embedding" {
  name                 = "embedding"
  cognitive_account_id = azurerm_cognitive_account.foundry.id

  model {
    format  = "OpenAI"
    name    = var.foundry_embedding_model.name
    version = var.foundry_embedding_model.version
  }

  sku {
    name     = var.foundry_embedding_model.sku
    capacity = var.foundry_embedding_model.capacity
  }

  # Deployments on one account are created sequentially by the service.
  depends_on = [azurerm_cognitive_deployment.chat]
}

resource "azurerm_role_assignment" "foundry_user" {
  for_each             = { web = azurerm_user_assigned_identity.web.principal_id, worker = azurerm_user_assigned_identity.worker.principal_id }
  scope                = azurerm_cognitive_account.foundry.id
  role_definition_name = "Cognitive Services OpenAI User"
  principal_id         = each.value
  principal_type       = "ServicePrincipal"
}
