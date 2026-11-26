# Director of Editorial Intelligence for Slack

Deploy this Kujo role to your Cloudflare account as a Slack bot. Pick a name for
your workspace and keep the role's bundled catalog portrait. The bot uses Google
Gemma 4 through Workers AI to plan, draft, and review in Slack threads. It has
no tools or access to other conversations.

## Deploy to Cloudflare

1. Select **Deploy to Cloudflare** from the agent's catalog setup page. Choose
   your own Cloudflare account and Git provider.
2. Create a 64-character lowercase hexadecimal setup key, for example with
   `openssl rand -hex 32`, and save it in your password manager. Set the key as
   the **KUJO_SETUP_KEY** secret for your Worker. Keep the key when redeploying.
3. Open the Worker's `workers.dev` address and enter your setup key.

Cloudflare hosting and model usage count against your account. Workers Free
enforces its allowances. Paid plans can charge for excess usage.
[Workers AI pricing](https://developers.cloudflare.com/workers-ai/platform/pricing/)

If you deploy directly with Wrangler, use `npm install` and
`npm run deploy -- --secrets-file PATH_TO_PRIVATE_JSON`. Keep that JSON file
outside the repository with owner-only permissions. It must contain
`{"KUJO_SETUP_KEY":"your private key"}`.

## Connect Slack

1. Enter the bot name you want to see in Slack. The Worker applies the role's
   catalog portrait automatically.
2. Open **Your Slack Apps → App Configuration Tokens**. Generate a temporary
   access token for your target workspace. Paste it into your Worker's setup
   page and select **Create Slack app**. Slack may require workspace admin
   permission. The configuration token is used for this request. The Worker
   encrypts the app credentials returned by Slack.
3. Follow the setup link to **Event Subscriptions** in Slack. Verify the
   Request URL shown by the Worker and save. Setup advances after the Worker
   receives Slack's signed challenge.
4. Select **Continue to catalog → Connect to Slack**. Choose your workspace
   and select **Allow** to grant `app_mentions:read` and `chat:write`.
5. Add your bot to a channel and mention it. Expect a reply in the same thread.
   Open `/setup` on your Worker to see the model-backed delivery result.

The first accepted mention from the installer selects the channel. Subsequent
model replies require a mention from that installer in the selected channel.
The Worker ignores mentions created before the current Slack installation.
Use the same `workers.dev` address for setup, OAuth, and events. The default cap is 100
model attempts per rolling day. Set `KUJO_DAILY_REPLIES` to an integer from 1 to
250 to change it. Cloudflare account quotas can apply first.

## Recovery and uninstall

If app creation was interrupted, check **Your Slack Apps** for the chosen name
before retrying. The recovery form can finish setup with the existing app ID,
client ID, client secret, and signing secret.

Uninstall the app from Slack to revoke its enrollment. Use the Worker setup
page to reconnect. Keep the Worker, Durable Object, and setup key while you
still use the installation. Delete your customer Worker after uninstalling if
you no longer need it.

[Slack app configuration](https://docs.slack.dev/app-manifests/configuring-apps-with-app-manifests/)
