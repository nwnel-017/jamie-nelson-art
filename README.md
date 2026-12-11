# Jamie Nelson Art

Live site: https://jamie-nelson-art.com

Jamie Nelson Art is a custom online portfolio and storefront I built for a professional artist to display and sell original artwork online. The project combines a curated gallery experience with a stripe payout so visitors can browse collections, view artwork details, and purchase available pieces directly through the site. It includes an internal dashboard with admin-only auth for the artist to edit their artworks, galleries, and manage orders.

### Payments Notice

The Stripe payment and payout flow for this project has been fully implemented. Live transaction processing is currently disabled for legal/compliance reasons, so the site operates in demonstration mode only.

## Project Goal

The aim of this project is to provide a polished, artist-focused platform that does two things well:

1. Present artwork in a clean, visual-first format that feels like a portfolio rather than a generic store.
2. Support direct sales with a simple checkout and order workflow that is easy to manage on the admin side.

The site includes public-facing gallery pages for visitors and an internal admin area for managing artwork, collections, cover images, and orders.

## Tech Stack

This project was built with:

- TypeScript
- Nuxt 4 for the SSR frontend application
- Nitro for server-side API routes and backend logic
- Supabase for authentication, PostgreSQL data storage, and file storage
- PostgreSQL as the core relational database
- Stripe for checkout, payments, and webhook-driven order processing
- Zod for form and request validation

## Key Features

- Artwork collections and individual artwork detail pages
- Image gallery support for each artwork
- Stripe Checkout integration for purchasing original artwork
- Stripe webhook handling for order creation and refund updates
- Supabase-backed image storage for artwork, gallery, and cover images
- Admin dashboard for managing inventory and orders

## Architecture Overview

The codebase is organized into a few clear layers:

- `app/` contains the Nuxt application, including pages, layouts, components, composables, and client-side utilities
- `server/api/` contains Nitro API route handlers
- `server/services/` contains backend business logic for artworks, collections, orders, dashboard stats, and storage
- `types/` contains shared application and database types
- `utils/validation/` contains validation logic for forms, images, and Stripe-related inputs

At a high level:

- The public site displays collections and artwork details
- Admin routes allow authenticated content management
- Stripe handles payment checkout
- Webhooks persist order data and update artwork availability
- Supabase stores structured data in PostgreSQL and image assets in storage buckets

## What I’m Building Now

I’m building an experimental feature to help the artist turn Canva designs into updates to the portfolio website. The goal is to let the artist describe and show the changes they want, with an AI agent handling the coding work. This feature is still being worked on.

At a high level, the design has three parts:

- **Design in Canva:** The artist sends a design and a short description of what they want to change through a custom Canva app.
- **Review the plan:** The backend analyzes the design, asks clarifying questions, and prepares a plan for the artist to approve.
- **Prepare the website update:** After approval, an AI agent works in an isolated environment to make the changes and open a pull request for review before anything is merged into the website.

### Discard a design preview

From the latest preview, the artist can request changes or discard the design. Discarding closes its unmerged pull request and removes its generated branch, Vercel previews, and uploaded images. The original Canva design stays available.

The **Clean up discarded design** GitHub Actions workflow uses repository variables `SUPABASE_URL`, `VERCEL_PROJECT_ID`, and `VERCEL_TEAM_ID` (when the project belongs to a team), plus repository secrets `SUPABASE_SERVICE_ROLE_KEY` and `VERCEL_TOKEN`. Use the same Supabase project as the design request backend and a Vercel token authorized to delete previews in the portfolio project.

Set `NUXT_PLANNING_WORKFLOW_REF` to the default branch in the preview environment so the cleanup runs from trusted code.

To recover from a failed run, use **Re-run failed jobs**. If cleanup never queued, run **Clean up discarded design** from the default branch with the recorded design request ID.

## Local Development

Install dependencies:

```bash
npm install
```

Start the development server:

```bash
npm run dev
```

Build for production:

```bash
npm run build
```

Preview the production build locally:

```bash
npm run preview
```

## Environment

The project expects environment variables for:

- Supabase URL and API keys
- Supabase service role key
- Stripe secret key
- Stripe webhook secret
- Stripe shipping rate IDs
- Admin email

## Summary

This project was designed as a real-world artwork portfolio for a working artist, with a strong emphasis on presentation, maintainability, and direct online sales. It reflects a full-stack TypeScript approach using Nuxt, Nitro, Supabase, PostgreSQL, and Stripe to deliver both the gallery experience and the supporting commerce workflow.
