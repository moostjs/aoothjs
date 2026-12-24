<script setup lang="ts">
import AccountSection from "./AccountSection.vue";
import CoverageSection from "./CoverageSection.vue";
import FamilySection from "./FamilySection.vue";
import HeroSection from "./HeroSection.vue";
import PasswordSection from "./PasswordSection.vue";
import PeopleSection from "./PeopleSection.vue";
import ProviderSection from "./ProviderSection.vue";
import SessionSection from "./SessionSection.vue";
import SignInSection from "./SignInSection.vue";
import SkillSection from "./SkillSection.vue";
import StartSection from "./StartSection.vue";
import UserTableSection from "./UserTableSection.vue";
import "./home.css";
</script>

<template>
  <div class="landing">
    <HeroSection />
    <PeopleSection />
    <SignInSection />
    <AccountSection />
    <UserTableSection />
    <ProviderSection />
    <PasswordSection />
    <SessionSection />
    <CoverageSection />
    <SkillSection />
    <FamilySection />
    <StartSection />
  </div>
</template>
