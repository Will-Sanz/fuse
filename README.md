# Can a coupon make shipping more expensive?

A shopper has $120 of groceries and a $30 coupon. Our store promises free shipping on carts worth at least $100 **before coupons**. The shopper should pay **$90**.

Two coding agents worked on [coupon discounts](https://github.com/Will-Sanz/fuse/blob/demo/checkout-coupons/checkout.ts) and [free shipping](https://github.com/Will-Sanz/fuse/blob/demo/checkout-shipping/checkout.ts) in parallel. Git combines their edits cleanly. In the combined code, applying the coupon makes shipping cost $10, bringing the total to **$100**.

[Open the combined checkout code](https://github.com/Will-Sanz/fuse/blob/demo/checkout-before/checkout.ts). Follow the three functions from top to bottom. The first prices the items, the second decides shipping, and the last adds them together. All amounts are in cents.

## Ask Codex

With the demo checkout open locally and Fuse connected, ask:

> Use Fuse to review the coupon and shipping branches. Why does a $120 cart with a $30 coupon cost $100 when the branches are combined? Show the decision in this chat and let me choose the shipping rule.

On a fresh clone the input branches are `origin/demo/checkout-coupons` and `origin/demo/checkout-shipping`. Keep the working copy on `demo/checkout` while Fuse inspects those branches. Choose the original subtotal for shipping. Review the test results and approve the exact change in the card.

## See the result

[Open the reference one-line diff on GitHub](https://github.com/Will-Sanz/fuse/compare/demo/checkout-before...demo/checkout-fixed). This is the correction from a completed Fuse review. Shipping reads the original cart subtotal, and the coupon still reduces the merchandise price.

| Same cart | Clean merge | Verified correction |
| --- | ---: | ---: |
| Merchandise | $90 | $90 |
| Shipping | $10 | $0 |
| Total | **$100** | **$90** |
| Compiles | Pass | Pass |
| Checkout policy test | Fail | Pass |

To publish a new live run after approval, ask Codex to put the applied `checkout.ts` on a fresh branch from `demo/checkout-before` and open a PR back to that branch. Its **Files changed** tab shows the live correction.

## First-time setup

Use Node 24, Docker and Codex with the [Fuse MCP server connected](https://github.com/Will-Sanz/fuse/blob/main/docs/integration.md). From a terminal:

```sh
git clone --branch demo/checkout https://github.com/Will-Sanz/fuse.git fuse-checkout-demo
cd fuse-checkout-demo
sh prepare.sh
```

Open that folder in a local Codex chat. Setup registers the compiler and policy test with Fuse and pins a Docker image for isolated checks. GitHub provides the code and references. The interactive review and approval take place in your local checkout.
