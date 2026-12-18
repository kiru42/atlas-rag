# ---------------------------------------------------------------- GitHub Actions OIDC
# The deploy workflow logs in with azure/login using this identity's client
# id: GitHub issues a short-lived OIDC token, Entra exchanges it. No Azure
# secret is stored in GitHub.
resource "azurerm_federated_identity_credential" "github" {
  name                      = "github-${var.github_environment}"
  user_assigned_identity_id = azurerm_user_assigned_identity.deploy.id
  audience                  = ["api://AzureADTokenExchange"]
  issuer                    = "https://token.actions.githubusercontent.com"
  subject                   = "repo:${var.github_repository}:environment:${var.github_environment}"
}

# Least privilege for deployments: update the two container apps only.
resource "azurerm_role_assignment" "deploy_container_apps" {
  for_each             = { web = azurerm_container_app.web.id, worker = azurerm_container_app.worker.id }
  scope                = each.value
  role_definition_name = "Contributor"
  principal_id         = azurerm_user_assigned_identity.deploy.principal_id
  principal_type       = "ServicePrincipal"
}
