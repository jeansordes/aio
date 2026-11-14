# aio project site

This folder is a framework-free static site. Cloudflare Pages can serve it directly.

## Connect Cloudflare Pages

1. In Cloudflare, create a Pages project named `aio` and connect the `jeansordes/aio` GitHub repository.
2. Select `main` as the production branch. Other branches can use Pages preview deployments.
3. Leave the root directory at the repository root, leave the build command empty, and set the build output directory to `site`.
4. Deploy the first version and confirm the generated `*.pages.dev` URL works.
5. In the Pages project, open **Custom domains**, add `aio.jzs.fr`, and complete the DNS record Cloudflare requests. Do not rely on a manually added CNAME before associating the hostname with the Pages project.

No account token, build dependency, or GitHub Actions workflow is required. Cloudflare's Git integration deploys the production branch and creates previews for other branches.

The current DNS for `aio.jzs.fr` did not resolve when this setup was prepared. Recheck the hostname and its DNS after adding it in Pages.
