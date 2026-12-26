<template>
  <router-view />
</template>

<script setup lang="ts">
import { onMounted } from 'vue';

onMounted(() => {
  document.documentElement.classList.add('pulldeck-ready');
});
</script>
