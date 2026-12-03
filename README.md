# Checkout demo: What should the shopper pay?

Two developers are using coding agents to update the same grocery store checkout. One agent adds [coupons](https://github.com/Will-Sanz/fuse/blob/demo/checkout-coupons/checkout.ts) so shoppers can get a discount on their groceries. The other adds [free shipping](https://github.com/Will-Sanz/fuse/blob/demo/checkout-shipping/checkout.ts) for carts worth at least $100 before coupons.

Now imagine a shopper with $120 of groceries and a $30 coupon. The cart qualifies for free shipping, and the coupon brings the price down to **$90**. At checkout, the shopper sees **$100**, including a $10 shipping charge.

The agents edited different functions. Git merged their changes cleanly, and the combined code compiles. **Where did the $10 charge come from?**

[Read the combined checkout code on GitHub](https://github.com/Will-Sanz/fuse/blob/demo/checkout-before/checkout.ts)

## Ask Codex

> Use Fuse to review the coupon and shipping branches. Show me why the shopper is charged $100 and let me choose how shipping should work. Then test the proposed fix and show me the exact change to approve.

<details>
<summary>Set up the demo on another machine</summary>

Use Node 24, Docker, and Codex with the [Fuse MCP server connected](https://github.com/Will-Sanz/fuse/blob/main/docs/integration.md).

```sh
git clone --branch demo/checkout https://github.com/Will-Sanz/fuse.git fuse-checkout-demo
cd fuse-checkout-demo
sh prepare.sh
git switch --detach "$(git merge-base origin/demo/checkout-coupons origin/demo/checkout-shipping)"
```

Open this folder in a local Codex chat. The two branches to review are `origin/demo/checkout-coupons` and `origin/demo/checkout-shipping`. The last command places the working copy at their shared starting point so Fuse can apply the approved change there.

</details>
